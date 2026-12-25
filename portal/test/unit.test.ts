import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, safeReturnUrl, sessionValid, stepUpValid, type MemberType } from '../src/authz.ts';
import { parseServices, parseAdmins, parseRedirects, parseLinks, parseSpan, Settings, type Service } from '../src/settings.ts';
import { renderCaddyfile } from '../src/caddy.ts';
import { hasMfa, identityOf } from '../src/oidc.ts';

const D = 'lab.example.org';
const svc = (over: Partial<Service> = {}): Service => ({
  id: 'whisper', host: `whisper.${D}`, name: 'Whisper', description: '', upstream: '127.0.0.1:9000',
  access: 'members', mfa: 'optional', apiPaths: [], web: true, show: true, ...over,
});
const ISS = 'https://id.example.org/realms/idp';
const m = { isAdmin: (p: { sub: string }) => p.sub === 'admin', typeOf: (p: { sub: string }) => (p.sub === 'member' || p.sub === 'student' ? p.sub : null) as MemberType | null };
const rules = { insecureDisable2fa: false };
const who = (sub: string, over = {}) => ({ iss: ISS, sub, hasMfa: false, ...over });

test('access rules', () => {
  assert.equal(decide(svc(), null, m, rules).result, 'login');
  assert.equal(decide(svc(), who('member'), m, rules).result, 'allow');
  assert.equal(decide(svc(), who('admin'), m, rules).result, 'allow', 'admins are members');
  assert.equal(decide(svc(), who('other'), m, rules).result, 'not-member');
  assert.equal(decide(svc(), who('student'), m, rules).result, 'members-only');
  assert.equal(decide(svc({ access: 'students' }), who('student'), m, rules).result, 'allow');
  assert.equal(decide(svc({ access: 'students' }), who('member'), m, rules).result, 'allow', 'lab members can use what students can');
  assert.equal(decide(svc({ access: 'students' }), who('other'), m, rules).result, 'not-member');
  assert.equal(decide(svc({ access: 'admins' }), who('student'), m, rules).result, 'not-admin');
  assert.equal(decide(svc({ access: 'admins' }), who('member'), m, rules).result, 'not-admin');
  assert.equal(decide(svc({ access: 'admins' }), who('admin'), m, rules).result, 'allow');
  assert.equal(decide(svc({ mfa: 'required' }), who('member'), m, rules).result, 'mfa');
  assert.equal(decide(svc({ mfa: 'required' }), who('member', { hasMfa: true }), m, rules).result, 'allow');
  assert.equal(decide(svc({ mfa: 'required' }), who('other', { hasMfa: true }), m, rules).result, 'not-member', 'membership before 2FA');
  assert.equal(decide(svc({ access: 'public' }), null, m, rules).result, 'allow');
  assert.equal(decide(svc({ mfa: 'required' }), who('member'), m, { insecureDisable2fa: true }).result, 'allow');
});

test('only addresses in the lab zone to return to', () => {
  const home = `https://${D}/`;
  assert.equal(safeReturnUrl(`https://whisper.${D}/x?y=1`, D), `https://whisper.${D}/x?y=1`);
  assert.equal(safeReturnUrl(`https://${D}/admin`, D), `https://${D}/admin`);
  for (const bad of [`https://evil.org/`, `https://${D}.evil.org/`, `http://whisper.${D}/`, `https://evil${D}/`,
    `https://user:pw@whisper.${D}/`, `https://whisper.${D}:8443/`, `//evil.org`, `javascript:alert(1)`, undefined, ''])
    assert.equal(safeReturnUrl(bad as any, D), home, String(bad));
});

test('services.yml', () => {
  const s = parseServices(`services:\n  whisper:\n    upstream: 127.0.0.1:9000\n    mfa: required\n    max_upload: 2.5GB\n    timeout: 3000s\n`, D);
  assert.equal(s[0].host, `whisper.${D}`);
  assert.equal(s[0].access, 'members');
  assert.equal(parseServices('services:\n  a:\n    upstream: 127.0.0.1:1\n    access: public\n', D)[0].mfa, 'optional');
  assert.equal(parseServices('services:\n  a:\n    upstream: 127.0.0.1:1\n', D)[0].mfa, 'optional', 'a second factor only where a service asks for it');
  const [model] = parseServices('services:\n  m:\n    upstream: 127.0.0.1:1\n    access: students\n    web: false\n    api: [/v1/systemone, /files/*]\n', D);
  assert.deepEqual([model.apiPaths, model.web, model.maxUpload], [['/v1/systemone', '/files/*'], false, '1MB']);
  for (const bad of [
    'services:\n  Bad_Name:\n    upstream: 127.0.0.1:1\n    mfa: optional',
    'services:\n  a:\n    upstream: nope\n    mfa: optional',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    access: everyone\n    mfa: optional',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    mfa: optional\n    typo: 1',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    mfa: sometimes',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    access: public\n    mfa: required',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    mfa: optional\n    api_bypass: [/api/*]', // removed: an app with its own login is public
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    web: false', // nothing to use it for
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    access: public\n    api: [/x]',
    ...['x', '/a b', '/a/*/b', '/a*', '"/a\\n}"'].map((p) => `services:\n  a:\n    upstream: 127.0.0.1:1\n    api: [${p}]`),
    'services:\n  a:\n    upstream: "127.0.0.1:1\\n}\\nevil {"\n    mfa: optional',
  ]) assert.throws(() => parseServices(bad, D), undefined, bad);
});

test('admins.yml', () => {
  assert.deepEqual(parseAdmins('admins:\n  0b6c7e1a-55c4-4f5e-9d3b-1e2f3a4b5c6d: Jane Doe\n'), [
    { sub: '0b6c7e1a-55c4-4f5e-9d3b-1e2f3a4b5c6d', name: 'Jane Doe' },
  ]);
  assert.throws(() => parseAdmins('admins: {}\n'), /at least one/);
  assert.throws(() => parseAdmins('admins:\n  abc: Jane\nlab: []\n'), /unknown section/);
  assert.throws(() => parseAdmins('admins:\n  "abc def": Jane\n'), /not an account ID/);
  assert.throws(() => parseAdmins('admins:\n  abc:\n'), /give a name/);
  assert.throws(() => parseAdmins('admins:\n  - abc\n'), /map/);
});

test('Caddyfile', () => {
  const services = parseServices(`services:\n  whisper:\n    upstream: 127.0.0.1:9000\n    mfa: optional\n    timeout: 300s\n  open:\n    upstream: 127.0.0.1:9001\n    access: public\n`, D);
  const f = renderCaddyfile(services, { labDomain: D, portalUpstream: '127.0.0.1:3000', acmeEmail: 'a@x.org' });
  assert.match(f, new RegExp(`^${D} \\{[\\s\\S]*respond @auth 404`, 'm'), 'the authorization endpoint is closed on the portal site');
  assert.match(f, /@large header_regexp Content-Length \^\[0-9\]\{7,\}\$\n\trespond @large 413/, 'the portal: no large forms');
  assert.match(f, /whisper\.lab\.example\.org \{\n\trequest_header -X-Auth-Request-Email\n\trequest_header -X-Auth-Request-User/);
  assert.match(f, /forward_auth 127\.0\.0\.1:3000 \{\n\t\t\turi \/auth/);
  const open = f.slice(f.indexOf('open.lab'));
  assert.doesNotMatch(open, /forward_auth/, 'public: no lab login');
  for (const site of [f.slice(f.indexOf('whisper.lab'), f.indexOf('open.lab')), open]) {
    assert.match(site, /request_header Cookie `;\\s\*lab_session/, 'the login cookie never reaches a service');
    assert.match(site, /request_header @key -Authorization/, 'and neither does an API key');
    assert.ok(site.indexOf('request_header Cookie') < site.indexOf('reverse_proxy'));
  }
  assert.doesNotMatch(f, /header @key >/, 'no limits without an API');
  const api = renderCaddyfile([svc({ apiPaths: ['/v1/*'] })], { labDomain: D, portalUpstream: '127.0.0.1:3000', acmeEmail: '' });
  assert.match(api, /header @key >X-RateLimit-Remaining \{http\.request\.header\.X-RateLimit-Remaining\}/);
  assert.match(f, /handle_errors 502 503 504 \{\n\t\t@page \{\n\t\t\tmethod GET\n\t\t\theader Accept \*text\/html\*\n\t\t\}\n\t\tredir @page https:\/\/lab\.example\.org\/unavailable\?service=whisper 302/, 'not running: the portal explains');
  assert.match(open, /handle_errors 502 503 504/, 'also for public services');
  assert.match(f, /\nimport \/etc\/caddy-local\/\*\.caddy\n$/, 'the admins\' own sites, last');
});

test('2FA claim', () => {
  assert.equal(hasMfa({ amr: ['pwd', 'mfa'] }, { claim: 'amr', value: 'mfa' }), true);
  assert.equal(hasMfa({ amr: ['pwd'] }, { claim: 'amr', value: 'mfa' }), false);
  assert.equal(hasMfa({ amr: 'mfa' }, { claim: 'amr', value: 'mfa' }), false);
  assert.equal(hasMfa({ acr: 'loa2' }, { claim: 'acr', value: 'loa2' }), true);
});

test('daily database copy: consistent, without sessions, 7 kept', async () => {
  const { Db } = await import('../src/db.ts');
  const { mkdtempSync, readdirSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(`${tmpdir()}/portal-`);
  const db = new Db(`${dir}/portal.db`);
  const a = { iss: ISS, sub: 'a' };
  db.upsertUser(a, 'a@x.org', true);
  db.addMember(a, 'Admin');
  db.insertSession({ id: 'h', ...a, email: 'a@x.org', email_verified: 1, has_mfa: 0, auth_at: 0, step_up_at: 0, id_token: 't', refresh_token: '', checked_at: 0, created_at: 0, last_seen: 0 });
  for (let d = 1; d <= 9; d++) db.backup(`${dir}/backups`, 7, new Date(Date.UTC(2026, 0, d)));
  assert.equal(db.backup(`${dir}/backups`, 7, new Date(Date.UTC(2026, 0, 9))), null, 'once a day');
  const files = readdirSync(`${dir}/backups`).sort();
  assert.deepEqual(files, [3, 4, 5, 6, 7, 8, 9].map((d) => `portal-2026-01-0${d}.db`));
  const copy = new DatabaseSync(`${dir}/backups/${files.at(-1)}`);
  assert.equal((copy.prepare('SELECT count(*) n FROM members').get() as { n: number }).n, 1);
  assert.equal((copy.prepare('SELECT count(*) n FROM sessions').get() as { n: number }).n, 0);
});

test('redirects: validated, rendered as permanent redirects', () => {
  const yml = `services:\n  whisper:\n    upstream: 127.0.0.1:9000\n    mfa: optional\nredirects:\n  whisper.example.org: https://whisper.${D}\n`;
  const services = parseServices(yml, D);
  const r = parseRedirects(yml, D, services);
  assert.deepEqual(r, [{ from: 'whisper.example.org', to: `https://whisper.${D}` }]);
  const f = renderCaddyfile(services, { labDomain: D, portalUpstream: '127.0.0.1:3000', acmeEmail: '' }, r);
  assert.match(f, /whisper\.example\.org \{\n\tredir https:\/\/whisper\.lab\.example\.org\{uri\} permanent\n\}/);
  for (const bad of [
    `redirects:\n  whisper.${D}: https://x.org`, // a service's own address
    `redirects:\n  ${D}: https://x.org`, // the portal
    `redirects:\n  old.example.org: http://x.org`, // not https
    `redirects:\n  old.example.org: https://x.org/path`, // not an origin
    `redirects:\n  old.example.org: "https://x.org {\\n}"`, // injection
    `redirects:\n  "old.example.org {": https://x.org`,
  ]) assert.throws(() => parseRedirects(`services:\n  whisper:\n    upstream: 127.0.0.1:9000\n    mfa: optional\n${bad}\n`, D, services), undefined, bad);
  assert.throws(() => parseServices(`servics:\n  a: {}\n`, D), /unknown section/);
});

test('users by issuer and account ID: the email address can change, membership stays', async () => {
  const { Db } = await import('../src/db.ts');
  const db = new Db(':memory:');
  const a = { iss: ISS, sub: 'a' };
  db.upsertUser(a, 'old@x.org', true);
  db.addMember(a, 'Admin');
  db.upsertUser(a, 'new@x.org', false);
  assert.equal(db.isMember(a), true);
  assert.equal(db.members().rows[0].email, 'new@x.org');
  assert.equal(db.isMember({ iss: 'https://other.example.org', sub: 'a' }), false, 'another issuer is another person');
  assert.equal(db.userByVerifiedEmail('new@x.org'), undefined, 'not verified');
  db.upsertUser(a, 'new@x.org', true);
  assert.equal(db.userByVerifiedEmail('new@x.org')?.sub, 'a');
  db.addRequest(a, 'A', 'hi');
  assert.equal(db.pendingRequests()[0].email, 'new@x.org');
  db.settleRequestsOf(a, 'Admin');
  assert.equal(db.pendingRequests().length, 0);
  assert.equal(db.lastRequestOf(a)?.status, 'approved');
});

test('an older database is refused, not silently changed', async () => {
  const { Db } = await import('../src/db.ts');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const file = `${mkdtempSync(`${tmpdir()}/portal-`)}/old.db`;
  new DatabaseSync(file).exec('CREATE TABLE members (email TEXT PRIMARY KEY)');
  assert.throws(() => new Db(file), /database version 0/);
});

test('session limits: the defaults, and per app', async () => {
  assert.equal(parseSpan('30m'), 1800);
  assert.equal(parseSpan('8h'), 28800);
  assert.equal(parseSpan('7d'), 604800);
  for (const bad of ['0m', '30', '1w', '-1h', '1.5h', '']) assert.equal(parseSpan(bad), undefined, bad);

  const yml = 'services:\n  jupyter:\n    upstream: 127.0.0.1:8888\n    mfa: optional\n    session_idle: 8h\n    session_max: 7d\n  notes:\n    upstream: 127.0.0.1:9001\n    mfa: optional\n';
  const [jupyter, notes] = parseServices(yml, D);
  assert.deepEqual([jupyter.sessionIdle, jupyter.sessionMax, notes.sessionIdle], [28800, 604800, undefined]);
  assert.throws(() => parseServices('services:\n  a:\n    upstream: 127.0.0.1:1\n    mfa: optional\n    session_idle: forever\n', D), /session_idle must be/);
  assert.throws(() => parseServices('services:\n  a:\n    upstream: 127.0.0.1:1\n    access: public\n    session_max: 7d\n', D), /no effect/);

  // A session 2 hours old, last used 1 hour ago: over the defaults (30 min idle), fine for the notebook server
  const defaults = { idle: 1800, max: 43200 };
  const s = { created_at: 0, last_seen: 3600 };
  assert.equal(sessionValid(s, 7200, defaults), false);
  assert.equal(sessionValid(s, 7200, { idle: 28800, max: 604800 }), true);
  assert.equal(sessionValid({ created_at: 0, last_seen: 43000 }, 43300, defaults), false, 'past the maximum, however active');

  // The portal keeps a session as long as the most generous app allows
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(`${tmpdir()}/portal-`);
  writeFileSync(`${dir}/services.yml`, yml);
  writeFileSync(`${dir}/admins.yml`, 'admins:\n  abc: Jane\n');
  const settings = new Settings(`${dir}/services.yml`, D);
  assert.deepEqual(settings.longestSession(defaults), { idle: 28800, max: 604800 });
});

test('sensitive actions: a 2FA login, renewed by each sensitive action (sudo mode)', () => {
  const limits = { idle: 900, max: 3600 };
  const login = { has_mfa: 1, auth_at: 0, step_up_at: 0 };
  assert.equal(stepUpValid(login, 600, limits), true, '10 minutes after the login');
  assert.equal(stepUpValid(login, 1000, limits), false, 'more than 15 minutes without a sensitive action');
  assert.equal(stepUpValid({ ...login, step_up_at: 2400 }, 3000, limits), true, 'renewed by an action 10 minutes ago');
  assert.equal(stepUpValid({ ...login, step_up_at: 3500 }, 3700, limits), false, 'more than an hour after the login, however active');
  assert.equal(stepUpValid({ ...login, has_mfa: 0 }, 60, limits), false, 'a login without a second factor');
  assert.equal(stepUpValid({ ...login, has_mfa: 0 }, 60, limits, true), true, 'unless 2FA is disabled for testing');
});

test('a pasted list of people to invite', async () => {
  const { parseInviteeList } = await import('../src/batch.ts');
  const { invitees, invalid } = parseInviteeList(
    'jane@example.org, Jane  Doe\r\n\nJOHN@example.org\n<ann@example.org>; Ann\tSmith\nnot an address\njane@example.org, Duplicate\nbob@example.org\tBob\n',
  );
  assert.deepEqual(invitees, [
    { email: 'jane@example.org', name: 'Jane Doe' },
    { email: 'john@example.org', name: 'john' },
    { email: 'ann@example.org', name: 'Ann Smith' },
    { email: 'bob@example.org', name: 'Bob' },
  ]);
  assert.deepEqual(invalid, ['not an address']);
});

test('who the user is, from the ID token: email in lower case, the name for display (or none)', async () => {
  assert.deepEqual(identityOf({ sub: 's', email: 'Anne@X.org', email_verified: true, name: ' Anne  de Vries ' }), { sub: 's', email: 'anne@x.org', emailVerified: true, name: 'Anne de Vries' });
  assert.equal(identityOf({ sub: 's', email: 'a@x.org', given_name: 'Anne', family_name: 'de Vries' }).name, 'Anne de Vries');
  assert.equal(identityOf({ sub: 's', email: 'a@x.org' }).name, '', 'no name: none');
  assert.equal(identityOf({ sub: 's', email: 'a@x.org', email_verified: 'true' }).emailVerified, false, 'only a real true counts');

  const { Db } = await import('../src/db.ts');
  const db = new Db(':memory:');
  const id = { iss: 'i', sub: 's' };
  db.upsertUser(id, 'a@x.org', true, 'Anne');
  db.upsertUser(id, 'a@x.org', true, '');
  assert.equal(db.getUser(id)!.name, 'Anne', 'a login without a name keeps the known one');
});

test('a database of v0.1.0 (version 2): the sessions start over, everything else stays', async () => {
  const { Db } = await import('../src/db.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const file = `${mkdtempSync(`${tmpdir()}/portal-`)}/v010.db`;
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE users (iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL, email_verified INTEGER NOT NULL, name TEXT,
      first_login INTEGER NOT NULL, last_login INTEGER NOT NULL, PRIMARY KEY (iss, sub));
    CREATE TABLE members (iss TEXT NOT NULL, sub TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (iss, sub));
    CREATE TABLE invitations (email TEXT PRIMARY KEY, name TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL);
    CREATE TABLE logins (state TEXT PRIMARY KEY);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, iss TEXT NOT NULL, sub TEXT NOT NULL, sid TEXT, email TEXT NOT NULL,
      email_verified INTEGER NOT NULL, has_mfa INTEGER NOT NULL, auth_at INTEGER NOT NULL, id_token TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    CREATE INDEX sessions_sid ON sessions (sid);
    INSERT INTO users VALUES ('i', 's', 'a@x.org', 1, 'Anne', 1, 1);
    INSERT INTO members VALUES ('i', 's', 'admin', 1);
    INSERT INTO sessions VALUES ('h', 'i', 's', NULL, 'a@x.org', 1, 0, 1, 't', 1, 1);
    PRAGMA user_version = 2;`);
  old.close();
  const db = new Db(file);
  assert.equal(db.getUser({ iss: 'i', sub: 's' })?.name, 'Anne', 'users stay');
  assert.ok(db.isMember({ iss: 'i', sub: 's' }), 'members stay');
  assert.equal(db.getSession('h'), undefined, 'the old sessions are gone');
  db.insertSession({ id: 'n', iss: 'i', sub: 's', email: 'a@x.org', email_verified: 1, has_mfa: 0, auth_at: 0, step_up_at: 0, id_token: 't', refresh_token: 'r', checked_at: 0, created_at: 0, last_seen: 0 });
  assert.equal(db.getSession('n')?.refresh_token, 'r', 'new sessions work');
  assert.doesNotThrow(() => new Db(file), 'and it opens again');
});

test('links to sites elsewhere, and icons', () => {
  const text = `services:\n  whisper:\n    upstream: 127.0.0.1:9000\n    mfa: optional\n    icon: whisper.svg\nlinks:\n  amcat:\n    name: AmCAT\n    url: https://amcat.example.org\n    show: everyone\n  wiki:\n    url: https://wiki.example.org/lab\n`;
  const services = parseServices(text, D);
  assert.equal(services[0].icon, 'whisper.svg');
  const links = parseLinks(text, services);
  assert.deepEqual(links.map((l) => [l.id, l.url, l.show]), [['amcat', 'https://amcat.example.org/', 'everyone'], ['wiki', 'https://wiki.example.org/lab', 'members']], 'members by default');
  for (const bad of [
    'links:\n  a:\n    url: http://a.example.org',
    'links:\n  a:\n    url: javascript:alert(1)',
    'links:\n  a:\n    url: https://a.example.org\n    show: admins',
    'links:\n  a:\n    url: https://a.example.org\n    icon: ../secret.svg',
    'links:\n  a:\n    url: https://a.example.org\n    typo: 1',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    mfa: optional\nlinks:\n  a:\n    url: https://a.example.org',
    'services:\n  a:\n    upstream: 127.0.0.1:1\n    mfa: optional\n    icon: a.exe',
  ]) assert.throws(() => parseLinks(bad, parseServices(bad, D)), undefined, bad);
});
