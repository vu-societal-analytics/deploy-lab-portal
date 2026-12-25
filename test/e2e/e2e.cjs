// The end-to-end test of the lab portal, in a browser: login, membership (requests, invitations), access per
// service, 2FA, sign-out (and independence from the provider's sign-in session), the session check (sessions
// ended at the provider end in the portal too), single sign-on, API keys and their limits, forged headers, and settings
// reloads. Run by ./run.sh, which
// starts Keycloak (realm.json), Mailpit, the portal and Caddy first.
const { chromium } = require('playwright');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

const KC = 'http://localhost:8080';
const MAIL = 'http://127.0.0.1:8025';
const PORTAL = 'https://lab.test';
const ADMIN_ID = 'e2e00000-0000-4000-8000-00000000ad01';
const PASSWORD = 'Passw0rd-123';
const WORK = `${__dirname}/.work`;

// ---- Small helpers
const failures = [];
let lastCheck = 'the start';
function check(name, ok, detail = '') {
  lastCheck = name;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `: ${detail}`}`);
  if (!ok) failures.push(name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value || Date.now() > end) return value;
    await sleep(500);
  }
}

/** The current code of the test user's authenticator app (RFC 6238). Keycloak uses the stored secret's
 *  characters as the key (an app would get them base32-encoded in the QR code). */
const OTP_SECRET = 'JBSWY3DPEHPK3PXP';
function totp(key = Buffer.from(OTP_SECRET)) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', key).update(counter).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

/** The key behind the base32 text that Keycloak shows when setting up an authenticator ("Unable to scan?") */
function base32(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...text.replace(/[\s=]/g, '').toUpperCase()].map((ch) => alphabet.indexOf(ch).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
}
/** Keycloak doesn't accept the same one-time code twice: wait for the next one */
async function nextCodePeriod() {
  const period = Math.floor(Date.now() / 30000);
  while (Math.floor(Date.now() / 30000) === period) await sleep(500);
}

/** curl against Caddy (lab.test on 127.0.0.1), for requests a browser can't make. Not synchronous: the
 *  test services run in this process, and must be able to answer. */
async function curl(url, args = []) {
  const host = new URL(url).hostname;
  const out = await execFile('curl', ['-sk', '-m', '10', '--noproxy', '*', '--resolve', `${host}:443:127.0.0.1`, '-o', '-', '-w', '\n%{http_code} %{redirect_url}', ...args, url])
    .then((r) => r.stdout)
    // A refusal can arrive while curl is still sending a large body: it then has the answer, but exits with an error
    // (92: HTTP/2 stream reset, 55 and 56: connection closed)
    .catch((e) => {
      if ([55, 56, 92].includes(e.code) && /\n[1-5]\d\d /.test(e.stdout)) return e.stdout;
      throw e;
    });
  const lines = out.split('\n');
  const [status, location] = lines.pop().split(' ');
  return { status: Number(status), location, body: lines.join('\n') };
}

async function mails(to) {
  const r = await fetch(`${MAIL}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`, { signal: AbortSignal.timeout(5000) });
  return (await r.json()).messages ?? [];
}

async function kcAdmin(method, path, body) {
  const t = await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'password', client_id: 'admin-cli', username: 'admin', password: 'admin-e2e' }),
    signal: AbortSignal.timeout(10000),
  }).then((r) => r.json());
  const headers = { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json' };
  const r = await fetch(`${KC}/admin/realms/test${path}`, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  return r.status === 204 || r.status === 201 || method === 'DELETE' ? null : r.json();
}

/** The provider's offline sessions of a user for the portal (the session check) */
async function offlineSessions(email) {
  const user = (await kcAdmin('GET', `/users?email=${encodeURIComponent(email)}&exact=true`))[0];
  const client = (await kcAdmin('GET', '/clients?clientId=lab-portal'))[0];
  return kcAdmin('GET', `/users/${user.id}/offline-sessions/${client.id}`);
}

/** Test services: answer with what they received from Caddy */
function echo(name, port) {
  http
    .createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ service: name, path: req.url, user: req.headers['x-auth-request-user'] ?? null, email: req.headers['x-auth-request-email'] ?? null, cookie: req.headers.cookie ?? null, authorization: req.headers.authorization ?? null, auth: Object.keys(req.headers).filter((h) => /^x.auth/.test(h)).sort() }));
    })
    .listen(port, '127.0.0.1')
    .unref();
}

/** Fills Keycloak's login form (the username is skipped when Keycloak asks to re-authenticate) */
async function keycloakLogin(page, email, { otp = false, otpKey } = {}) {
  const stuck = async (step) => {
    const text = await page.locator('body').innerText().catch(() => '');
    throw new Error(`Signing in as ${email}, ${step}, at ${page.url()}: ${text.slice(0, 400)}`);
  };
  await page.waitForSelector('#password', { timeout: 15000 }).catch(() => stuck('no password field'));
  if (await page.locator('#username').isVisible().catch(() => false)) await page.fill('#username', email);
  await page.fill('#password', PASSWORD);
  await page.click('#kc-login');
  if (otp) {
    await page.waitForSelector('#otp', { timeout: 15000 }).catch(() => stuck('no one-time code field'));
    await page.fill('#otp', totp(otpKey));
    await page.click('#kc-login');
  }
  await page.waitForURL((u) => !u.toString().startsWith(KC), { timeout: 15000 }).catch(() => stuck('still at the provider'));
}

const json = async (page) => JSON.parse(await page.locator('body').innerText());

// Never hang: give up after 10 minutes
setTimeout(() => {
  console.log(`FAIL the test took too long (after: ${lastCheck})`);
  process.exit(2);
}, 10 * 60_000).unref();

(async () => {
  echo('notes', 9001);
  echo('secret', 9002);
  echo('admintool', 9003);
  echo('decide', 9004);
  // Caddy has no health check: wait until it answers on 443 (with its certificate)
  fs.writeFileSync(`${WORK}/large.json`, JSON.stringify({ state: 'x'.repeat(2e6) }));
  if (!(await until(async () => (await curl(`${PORTAL}/health`)).status === 200, 30000))) throw new Error('Caddy does not answer on https://lab.test');
  const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP lab.test 127.0.0.1, MAP *.lab.test 127.0.0.1'] });
  const person = async () => (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  const ids = {};
  try {
    // ---- Login, and the first admin
    const anon = await person();
    await anon.goto('https://notes.lab.test/');
    check('a service without a session sends to the login', anon.url().startsWith(`${KC}/realms/test/`));
    await anon.goto(PORTAL);
    const publicCards = await anon.locator('.services').innerText();
    check('the overview before signing in: links and services, and what they need', publicCards.includes('Elsewhere') && /Notes[^]*Sign in required/.test(publicCards) && !publicCards.includes('Admin tool'), publicCards);
    const icon = await curl(`${PORTAL}/icons/notes.svg`);
    check('the icons, through Caddy', icon.status === 200 && icon.body.includes('<svg'));

    const admin = await person();
    await admin.goto(`${PORTAL}/`);
    await admin.click('main a.button:has-text("Sign in")');
    await keycloakLogin(admin, 'admin@x.org', { otp: true });
    check('the admin (moved from admins.yml into the portal) sees the services', (await admin.locator('.services').innerText()).includes('Admin tool'));
    check('"Account settings" in the user menu: the provider\'s account page', (await admin.locator('.usermenu a', { hasText: 'Account settings' }).getAttribute('href')).startsWith(`${KC}/realms/test/account?referrer=lab-portal`));
    await admin.goto(`${PORTAL}/profile`);
    check('the profile shows the account ID', (await admin.locator('main').innerText()).includes(ADMIN_ID));
    await admin.goto(`${PORTAL}/admin/admins`);
    const adminsTab = await admin.locator('main').innerText();
    check('the Admins tab lists the admin, with the address from the login, and request emails on', adminsTab.includes('admin@x.org') && (await admin.locator('button.switch[aria-checked="true"]').count()) === 1);

    // ---- A membership request
    const applicant = await person();
    await applicant.goto('https://notes.lab.test/some/page');
    await keycloakLogin(applicant, 'applicant@x.org');
    check('a non-member is sent to the membership page', applicant.url().startsWith(`${PORTAL}/access`) && (await applicant.content()).includes('Request membership'));
    ids.applicant = (await kcAdmin('GET', '/users?email=applicant@x.org&exact=true'))[0].id;
    await applicant.fill('input[name=name]', 'Ann Applicant');
    await applicant.fill('input[name=institution]', 'Example University');
    await applicant.fill('textarea[name=message]', 'PhD student, X project');
    await applicant.click('button:has-text("Request membership")');
    check('the request is waiting', (await applicant.content()).includes('is waiting for a lab admin'));
    check('the admins get an email', !!(await until(async () => (await mails('admin@x.org')).find((m) => m.Subject === 'Lab membership requests'))));

    await admin.goto(`${PORTAL}/admin`);
    const requestsTab = await admin.locator('main').innerText();
    check('the Requests tab shows the request, with the institution', requestsTab.includes('PhD student, X project') && requestsTab.includes('Example University'));
    await admin.click('button:has-text("Approve as lab member")');
    check('approved: a welcome email', !!(await until(async () => (await mails('applicant@x.org')).find((m) => m.Subject.startsWith('Welcome')))));

    await applicant.goto('https://notes.lab.test/some/page');
    const seen = await json(applicant);
    check('the member reaches the service, which gets the account ID and the address', seen.user === ids.applicant && seen.email === 'applicant@x.org', JSON.stringify(seen));

    // ---- Access per service
    await applicant.goto('https://secret.lab.test/');
    check('mfa: required without a second factor: explained', applicant.url().startsWith(`${PORTAL}/mfa`) && (await applicant.content()).includes('requires a sign-in with a second factor'));
    await applicant.click('a.button:has-text("Sign in with your second factor")');
    await keycloakLogin(applicant, 'applicant@x.org');
    check('after signing in again without one: how to add one', applicant.url().includes('retried=1') && (await applicant.content()).includes('has none yet'));
    // A fresh login right after the last one must still be asked for (Keycloak skips max_age=0 within the second)
    await applicant.goto(`${PORTAL}/login?step_up=1&rd=${encodeURIComponent(`${PORTAL}/`)}`);
    check('a fresh login is asked for, also right after a login', applicant.url().startsWith(KC));
    await keycloakLogin(applicant, 'applicant@x.org');
    await applicant.goto('https://admintool.lab.test/');
    check('admins only: refused for a member', (await applicant.content()).includes('only for lab admins'));
    await applicant.goto(`${PORTAL}/admin`);
    check('the admin page: refused for a member', (await applicant.content()).includes('only for lab admins'));
    await admin.goto('https://secret.lab.test/');
    check('mfa: required, with a second factor: allowed', (await json(admin)).service === 'secret');
    await admin.goto('https://admintool.lab.test/');
    check('admins only: allowed for the admin', (await json(admin)).service === 'admintool');
    await admin.goto('https://down.lab.test/');
    check('a service that is not running: the portal explains', admin.url() === `${PORTAL}/unavailable?service=down` && (await admin.content()).includes('Down is not running at the moment'));
    const gone = await curl('https://gone.lab.test/api', ['-X', 'POST']);
    check('... and other clients get a short error', gone.status === 503 && gone.body.includes('not running'), `${gone.status} ${gone.body}`);

    // ---- Invitations
    const invite = async (email, name) => {
      await admin.goto(`${PORTAL}/admin/invite`);
      await admin.fill('form[action="/admin/invitations"] input[name=email]', email);
      await admin.fill('form[action="/admin/invitations"] input[name=name]', name);
      await admin.click('button:has-text("Invite")');
      return admin.locator('.note').innerText();
    };
    check('invite someone new', (await invite('Invitee@x.org', 'Ivy Invitee')).includes('Invitation sent to invitee@x.org'));
    check('the invitation is emailed', !!(await until(async () => (await mails('invitee@x.org')).find((m) => m.Subject.startsWith('Invitation')))));
    const invitee = await person();
    await invitee.goto(`${PORTAL}/login`);
    await keycloakLogin(invitee, 'invitee@x.org');
    check('the first sign-in with the invited, verified address: a member', (await invitee.locator('h1').innerText()) === 'Lab services');
    await admin.goto(`${PORTAL}/admin/invite`);
    const usedUp = !(await admin.locator('main').innerText()).includes('invitee@x.org');
    await admin.goto(`${PORTAL}/admin/log`);
    check('the invitation is used up, and logged', usedUp && (await admin.locator('main').innerText()).includes('invited, joined'));

    await invite('unverified@x.org', 'Una Unverified');
    const unverified = await person();
    await unverified.goto(`${PORTAL}/login`);
    await keycloakLogin(unverified, 'unverified@x.org');
    check('an invited but unverified address: not a member', (await unverified.content()).includes('first verify your email address'));
    check('... and no request form', (await unverified.locator('form[action="/request"]').count()) === 0);

    // A request, rejected; then an invitation for someone who already signed in: a member at once
    const other = await person();
    await other.goto(`${PORTAL}/login`);
    await keycloakLogin(other, 'other@x.org');
    await other.fill('input[name=name]', 'Otto Other');
    await other.click('button:has-text("Request membership")');
    await admin.goto(`${PORTAL}/admin`);
    await admin.locator('tr', { hasText: 'other@x.org' }).locator('button:has-text("Reject")').click();
    await other.goto(`${PORTAL}/`);
    check('rejected: told so, no new request for a while', (await other.content()).includes('was not approved') && (await other.locator('form[action="/request"]').count()) === 0);
    check('invite someone who already signed in: a member at once', (await invite('other@x.org', 'Otto Other')).includes('has access now'));
    await other.goto(`${PORTAL}/`);
    check('... and they see the services', (await other.locator('h1').innerText()) === 'Lab services');

    // ---- Admins: added by email on the Admins tab, every change emailed to all admins
    await admin.goto(`${PORTAL}/admin/admins`);
    await admin.fill('form[action="/admin/admins/invite"] input[name=email]', 'other@x.org');
    await admin.click('button:has-text("Add admin")');
    check('an admin adds an admin by email (signed in before: at once)', (await admin.locator('.note').innerText()).includes('is now an admin'));
    check('... and every admin gets an email about it', !!(await until(async () => (await mails('admin@x.org')).find((m) => m.Subject === 'Lab admins changed'))));
    await other.goto(`${PORTAL}/`);
    check('... and the new admin sees the Admin link', (await other.locator('header nav').innerText()).includes('Admin'));
    await admin.goto(`${PORTAL}/admin/admins`);
    await admin.locator('tr', { hasText: 'other@x.org' }).locator('button:has-text("Remove")').click();
    check('... and is removed as admin again (staying a member)', !(await admin.locator('main table').first().innerText()).includes('other@x.org'));

    // ---- Inviting several people at once (without emails)
    await admin.goto(`${PORTAL}/admin/invite`);
    await admin.click('details.batch summary');
    await admin.fill('form[action="/admin/invitations/batch"] textarea', 'batch@x.org, Bea Batch\nnot an address\nother@x.org\nBatch@x.org');
    await admin.click('form[action="/admin/invitations/batch"] button');
    const summary = await admin.locator('.note').innerText();
    check('a list: invited, already members and invalid lines counted (duplicates once)',
      summary.includes('Invited: 1') && summary.includes('Already lab members: 1') && summary.includes('not an email address: 1') && summary.includes('not an address'), summary);
    await sleep(1500);
    check('... without emails, unless asked', (await mails('batch@x.org')).length === 0);
    const batchUser = await person();
    await batchUser.goto(`${PORTAL}/login`);
    await keycloakLogin(batchUser, 'batch@x.org');
    check('... and the invited person is a member at their first sign-in', (await batchUser.locator('h1').innerText()) === 'Lab services');

    // ---- Two-factor sign-in: advised, and set up in a few clicks
    check('without a second factor: advice on the overview', (await batchUser.locator('.advice').innerText()).includes('Recommended: two-factor sign-in'));
    await batchUser.click('.advice a:has-text("Set it up")');
    await batchUser.click('a:has-text("Set up a passkey")');
    check('"Set up a passkey": straight to that page of Keycloak, without asking for the password again', batchUser.url().startsWith(KC) && (await batchUser.locator('body').innerText()).includes('Passkey Registration'), batchUser.url());
    await batchUser.goto(`${PORTAL}/two-factor`);
    await batchUser.click('a:has-text("Set up an app")');
    await batchUser.click('#mode-manual');
    const otpKey = base32(await batchUser.locator('#kc-totp-secret-key').innerText());
    await batchUser.fill('#totp', totp(otpKey));
    await batchUser.click('#saveTOTPBtn');
    await batchUser.waitForURL(`${PORTAL}/two-factor?set-up=done`);
    check('"Set up an app": set up, and back in the portal', (await batchUser.locator('.note').innerText()).includes("It's set up"));
    await nextCodePeriod();
    await batchUser.click('.note a:has-text("Sign in with it")');
    await keycloakLogin(batchUser, 'batch@x.org', { otp: true, otpKey });
    check('... signing in with it: the advice is gone, and services that require it open', (await batchUser.locator('.advice').count()) === 0);
    await batchUser.goto('https://secret.lab.test/');
    check('... (a service with mfa: required)', (await json(batchUser)).service === 'secret');
    const accountLink = await admin.locator('.usermenu a', { hasText: 'Account settings' }).getAttribute('href');
    check('the account page link has the way back (referrer)', accountLink.includes('referrer=lab-portal') && accountLink.includes(encodeURIComponent('https://lab.test/callback')));

    // ---- Single sign-on: the browser keeps its sign-in session at the provider, and signing in again is silent
    const sso = await person();
    await sso.goto(`${PORTAL}/login`);
    await keycloakLogin(sso, 'other@x.org');
    const again = async (page) => {
      await page.context().clearCookies({ name: 'lab_session' });
      await page.goto('https://notes.lab.test/');
      return !page.url().startsWith(KC) && (await json(page)).service === 'notes';
    };
    check('without the portal session, but signed in at the provider: no password', await again(sso));
    await sleep(3000); // longer than the interval of the session check
    await sso.goto('https://notes.lab.test/');
    check('... and the new session survives the session check', !sso.url().startsWith(KC) && (await json(sso)).service === 'notes');
    await sso.goto(`${PORTAL}/login?step_up=1&rd=${encodeURIComponent('https://notes.lab.test/')}`);
    await keycloakLogin(sso, 'other@x.org').catch(() => {});
    await sleep(3000);
    await sso.goto('https://notes.lab.test/');
    check('... also after signing in anew over an old session', !sso.url().startsWith(KC) && (await json(sso)).service === 'notes', sso.url());
    // Two tabs at the login page at the same time
    const tabs = await person();
    const tab2 = await tabs.context().newPage();
    await tabs.goto('https://notes.lab.test/one');
    await tab2.goto('https://notes.lab.test/two');
    await keycloakLogin(tabs, 'other@x.org');
    check('two tabs at the login page: the first arrives', (await json(tabs)).path === '/one');
    await tab2.goto('https://notes.lab.test/two');
    check('... and the second needs no login any more', (await json(tab2)).path === '/two');

    // ---- What a service gets to see of the visitor's credentials: nothing
    const open = await sso.context().newPage();
    await sso.context().addCookies([{ name: 'own', value: 'cookie', domain: 'open.lab.test', path: '/' }]);
    for (const site of ['notes', 'open']) {
      await open.goto(`https://${site}.lab.test/`);
      const got = await json(open);
      check(`the login cookie does not reach a service (${site})`, !/lab_session/.test(got.cookie ?? '') && (site !== 'open' || got.cookie === 'own=cookie'), got.cookie);
    }

    // ---- Students and API keys
    await admin.goto(`${PORTAL}/admin/members`);
    await admin.locator('tr', { hasText: 'batch@x.org' }).locator('a:has-text("Change")').click();
    await admin.check('input[name=type][value=student]');
    await admin.fill('input[name=course]', 'Content analysis');
    await admin.fill('input[name=ends]', '2099-06-30');
    await admin.click('button:has-text("Save")');
    check('a lab member becomes a student, with a course and an end date', (await admin.locator('main').innerText()).includes('student (Content analysis), until 2099-06-30'));
    await batchUser.goto('https://notes.lab.test/');
    check('... who has no access to a service for lab members', (await batchUser.content()).includes('is only for lab members'));
    await batchUser.goto(`${PORTAL}/api-keys`);
    await batchUser.fill('input[name=name]', 'e2e');
    await batchUser.click('button:has-text("Make a key")');
    const key = await batchUser.locator('pre.key code').innerText();
    check('a student makes an API key', /^lab_[A-Za-z0-9_-]{43}$/.test(key));
    const api = (path, k = key, args = []) => curl(`https://decide.lab.test${path}`, ['-i', ...(k ? ['-H', `Authorization: Bearer ${k}`] : []), ...args]);
    const post = ['-X', 'POST', '-H', 'Content-Type: application/json', '-H', 'X-Auth-Request-User: forged', '-H', 'X-RateLimit-Remaining: 99', '-d', '{"state":"x"}'];
    const first = await api('/v1/systemone', key, post);
    const got = JSON.parse(first.body.split(/\r?\n\r?\n/).pop());
    check('... a script uses the service with it, and the service gets the account', first.status === 200 && got.service === 'decide' && got.email === 'batch@x.org' && got.user !== 'forged', first.body);
    check('... but not the key', got.authorization === null);
    check('... with what is left of the limit in the answer', /x-ratelimit-limit: 3\r?\n/i.test(first.body) && /x-ratelimit-remaining: 2\r?\n/i.test(first.body), first.body);
    check('... only on the API paths', (await api('/admin')).status === 403);
    check('without a key: 401, as JSON', (await api('/v1/systemone', null, post)).status === 401);
    const withHeaders = (...headers) => curl('https://decide.lab.test/v1/systemone', ['--http1.1', ...[`Authorization: Bearer ${key}`, ...headers].flatMap((h) => ['-H', h])]);
    const spelled = await withHeaders('X-Auth-Request-User: me', 'X_Auth_Request_User: me', 'X-Auth_Request-Email: me', 'X-Auth-Request_User: me');
    check('forged identity headers do not reach a service, however they are spelled', spelled.status === 200 && JSON.parse(spelled.body).auth.join() === 'x-auth-request-email,x-auth-request-user', spelled.body);
    await api('/v1/systemone', key, post);
    const over = await api('/v1/systemone', key, post);
    check('over the limit: 429, with Retry-After', over.status === 429 && /retry-after: \d+\r?\n/i.test(over.body) && over.body.includes('rate_limit_exceeded'), over.body);
    const dropped = await withHeaders('Connection: close, X-Auth-Request-User');
    check('the identity cannot be left out (Connection header)', dropped.status === 400, `${dropped.status} ${dropped.body}`);
    const flood = await curl(`${PORTAL}/admin/members/person`, ['-X', 'POST', '-H', `Origin: ${PORTAL}`, '--data-binary', `@${WORK}/large.json`]);
    check('the portal refuses a large form', flood.status === 413, String(flood.status));
    const large = await curl('https://decide.lab.test/v1/systemone', ['-X', 'POST', '-H', `Authorization: Bearer ${key}`, '-H', 'Content-Type: application/json', '--data-binary', `@${WORK}/large.json`]);
    check('a request that is too large is refused', [413, 429, 502].includes(large.status), String(large.status));
    await batchUser.goto(`${PORTAL}/api-keys`);
    await batchUser.click('button:has-text("Revoke")');
    check('revoked: 401 at once', (await api('/v1/systemone', key, post)).status === 401);
    await admin.goto(`${PORTAL}/admin/members?type=student`);
    await admin.locator('tr', { hasText: 'batch@x.org' }).locator('a:has-text("Change")').click();
    check('an admin sees how much someone used', /decide\s+3\s+[12]/.test(await admin.locator('main').innerText()), await admin.locator('main').innerText());
    await admin.check('input[name=type][value=member]');
    await admin.click('button:has-text("Save")');

    // ---- Requests from other sites, forged headers
    check('a form post from another site is refused (CSRF)', (await curl(`${PORTAL}/admin/invitations`, ['-X', 'POST', '-H', 'Origin: https://evil.test', '-d', 'email=x@x.org&name=X'])).status === 403);
    const forged = await curl('https://open.lab.test/', ['-H', 'X-Auth-Request-Email: forged@x.org', '-H', 'X-Auth-Request-User: forged']);
    check('forged identity headers are removed (a public service)', forged.status === 200 && JSON.parse(forged.body).email === null && JSON.parse(forged.body).user === null, forged.body);
    const ownSite = await curl('https://other.test/');
    check("an admin's own site outside the lab zone (config/caddy/*.caddy)", ownSite.status === 200 && ownSite.body.includes('a site of its own'), `${ownSite.status} ${ownSite.body}`);
    check('a request with an Authorization header still needs the lab login', (await curl('https://notes.lab.test/api/items', ['-H', 'Authorization: Bearer x'])).status === 302);
    check('the authorization endpoint is closed on the portal site', (await curl(`${PORTAL}/auth`)).status === 404);

    // ---- Settings: a new service; an invalid file keeps the previous settings
    const servicesFile = `${WORK}/config/services.yml`;
    const services = fs.readFileSync(servicesFile, 'utf8');
    // (a new service goes under services:, at the top of the file)
    const withService = (entry) => services.replace('services:\n', `services:\n${entry}`);
    fs.writeFileSync(servicesFile, withService('  late:\n    name: Late\n    upstream: 127.0.0.1:9003\n    mfa: optional\n'));
    const late = await until(async () => {
      await applicant.goto('https://late.lab.test/');
      return (await json(applicant)).service === 'admintool';
    }, 20000);
    check('a new service in services.yml works within seconds', !!late);
    fs.writeFileSync(servicesFile, withService('  late:\n    name: Late\n    upstream: 127.0.0.1:9003\n    mfa: optional\n  broken:\n    upstream: nope\n'));
    await sleep(5000);
    await applicant.goto('https://late.lab.test/');
    check('an invalid services.yml: the previous settings stay', (await json(applicant)).service === 'admintool');
    fs.writeFileSync(servicesFile, services);

    // ---- Removing a member: at once
    await admin.goto(`${PORTAL}/admin/members`);
    await admin.locator('tr', { hasText: 'applicant@x.org' }).locator('a:has-text("Change")').click();
    await admin.click('form[action="/admin/members/remove"] button');
    check('... which also ends their session at the provider', !!(await until(async () => (await offlineSessions('applicant@x.org')).length === 0)));
    await applicant.goto('https://notes.lab.test/');
    // their session ended with the removal; the provider may still remember them, or ask for the password
    if (applicant.url().startsWith(KC)) await keycloakLogin(applicant, 'applicant@x.org');
    check('a removed member loses access at once', (await applicant.content()).includes('only for lab members'));

    // ---- The session check: sessions ended at the provider end here too (within OIDC_SESSION_CHECK_INTERVAL)
    check('a sign-in is listed at the provider, as an offline session (the account console shows it)', (await offlineSessions('other@x.org')).length >= 1);
    // The user, in the account console: Device activity, "Sign out all devices"
    await other.goto(`${KC}/realms/test/account/account-security/device-activity`);
    const signOutAll = other.getByRole('button', { name: 'Sign out all devices' });
    await other.locator('#password').or(signOutAll).first().waitFor({ timeout: 15000 });
    if (await other.locator('#password').isVisible()) {
      // the account console is at the provider itself: sign in there
      if (await other.locator('#username').isVisible()) await other.fill('#username', 'other@x.org');
      await other.fill('#password', PASSWORD);
      await other.click('#kc-login');
    }
    await signOutAll.click();
    await other.getByRole('dialog').getByRole('button', { name: /sign out|confirm|yes/i }).click();
    await sleep(3000);
    await other.goto('https://notes.lab.test/');
    check('the user signs out all devices in the account console: signed out here too', other.url().startsWith(KC));
    await keycloakLogin(other, 'other@x.org');
    // An admin ends the session at the provider
    const session = (await offlineSessions('other@x.org'))[0];
    await kcAdmin('DELETE', `/sessions/${session.id}?isOffline=true`);
    await kcAdmin('DELETE', `/sessions/${session.id}?isOffline=false`); // the browser's sign-in session has the same ID
    await sleep(3000);
    await other.goto('https://notes.lab.test/');
    check('an admin ends the session in Keycloak: signed out here too', other.url().startsWith(KC));
    await keycloakLogin(other, 'other@x.org');
    // An admin disables the user
    const batch = (await kcAdmin('GET', '/users?email=batch@x.org&exact=true'))[0];
    await kcAdmin('PUT', `/users/${batch.id}`, { ...batch, enabled: false });
    await sleep(3000);
    await batchUser.goto('https://notes.lab.test/');
    check('a disabled user: signed out here too', batchUser.url().startsWith(KC));
    await kcAdmin('PUT', `/users/${batch.id}`, { ...batch, enabled: true });
    // A new email address and name in Keycloak reach the portal at the next session check
    const otto = (await kcAdmin('GET', '/users?email=other@x.org&exact=true'))[0];
    await kcAdmin('PUT', `/users/${otto.id}`, { ...otto, email: 'otto@x.org', emailVerified: true, firstName: 'Otto', lastName: 'Renamed' });
    await sleep(3000);
    await other.goto('https://notes.lab.test/');
    const seenOtto = await json(other);
    check('a new email address in Keycloak reaches the services at the next session check', seenOtto.email === 'otto@x.org', JSON.stringify(seenOtto));
    await admin.goto(`${PORTAL}/admin/members`);
    check('... and admins see the name from the provider', (await admin.locator('main').innerText()).includes('Otto Renamed'));

    // ---- Signing out, here and at the provider
    await invitee.click('.usermenu summary');
    await invitee.click('button:has-text("Sign out")');
    await invitee.waitForURL(`${PORTAL}/signed-out`);
    check('sign-out ends the offline session at the provider too', (await offlineSessions('invitee@x.org')).length === 0);
    await invitee.goto('https://notes.lab.test/');
    check('signed out: the next visit asks for the password again', invitee.url().startsWith(KC) && (await invitee.locator('#password').count()) === 1);
    await keycloakLogin(invitee, 'invitee@x.org');
    // Another app signs out: Keycloak's end-session endpoint (with its confirmation) ends the sign-in session there
    await invitee.goto(`${KC}/realms/test/protocol/openid-connect/logout?client_id=lab-portal`);
    await invitee.locator('#kc-logout').click();
    await sleep(3000);
    await invitee.goto('https://notes.lab.test/');
    check("signed out at the provider by another app's sign-out: the portal session stays", (await json(invitee)).service === 'notes');
    // An admin's "Sign out" on the user's page in Keycloak: ends every token issued before it, offline ones too
    // (Keycloak counts in whole seconds: wait a moment on either side)
    await sleep(1500);
    const user = (await kcAdmin('GET', '/users?email=invitee@x.org'))[0];
    await kcAdmin('POST', `/users/${user.id}/logout`);
    await sleep(3000);
    await invitee.goto('https://notes.lab.test/');
    check('an admin signs the user out in Keycloak: signed out here too', invitee.url().startsWith(KC));

    // ---- The portal's session outlives the provider's sign-in session (60 seconds idle in this realm): the
    //      offline session (the session check) has its own limits
    console.log('... waiting 70 seconds (the provider sign-in session expires)');
    await sleep(70000);
    // First the app with its own 30-second idle limit (any visit counts as activity for all apps)
    await other.goto('https://brief.lab.test/');
    check("an app's own shorter limit (30 s idle): sign in again for that app", !other.url().startsWith('https://brief.lab.test'));
    await other.goto('https://notes.lab.test/');
    check("the portal's session outlives the provider's sign-in session, and the other apps keep it", (await json(other)).service === 'notes');

    // ---- The daily copy of the database
    check('a copy of the database is in backups/', fs.readdirSync(`${WORK}/backups`).some((f) => /^portal-\d{4}-\d{2}-\d{2}\.db$/.test(f)));
  } catch (error) {
    check('no unexpected errors', false, error.stack);
  } finally {
    await browser.close();
  }
  console.log(failures.length ? `\n${failures.length} FAILED` : '\nALL PASSED');
  process.exit(failures.length ? 1 : 0);
})();
