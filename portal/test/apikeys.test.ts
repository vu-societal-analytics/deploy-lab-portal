// API keys: who can make them, for what, what a request with one gets, and the limits
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { devPortal } from './helpers.ts';
import { isApiPath, keyFrom } from '../src/apikeys.ts';
import { Db, dayOf } from '../src/db.ts';
import { RateLimiter, secondsUntilMidnight } from '../src/limits.ts';
import { parsePlans, parseServices } from '../src/settings.ts';

const SERVICES = `services:
  decide:
    name: Decision model
    upstream: 127.0.0.1:8000
    access: students
    web: false
    api: [/v1/systemone]
  whisper:
    name: Whisper
    upstream: 127.0.0.1:9000
    access: members
    mfa: required
    api: [/api/*]
  notes:
    upstream: 127.0.0.1:9001
    access: students
plans:
  student: {per_minute: 2, per_day: 3}
  large:
    name: Large
    per_minute: 100
    per_day: 1000
    services:
      whisper: {per_minute: 1}
`;

async function setup() {
  const portal = devPortal(SERVICES);
  const { app, db, signIn, post, id } = portal;
  /** Makes a key on the page, and returns it */
  const makeKey = async (h: Record<string, string>, service: string, days = '90') => {
    const html = await (await post(h, '/api-keys', { name: 'my laptop', service, days })).text();
    return /lab_[A-Za-z0-9_-]{43}/.exec(html)?.[0];
  };
  /** What Caddy asks the portal for a request to a service */
  const ask = async (service: string, path: string, headers: Record<string, string> = {}) => {
    const res = await app.request('/auth', { headers: { 'X-Forwarded-Host': `${service}.localhost`, 'X-Forwarded-Uri': path, ...headers } });
    const text = await res.text();
    return { status: res.status, headers: res.headers, error: text.startsWith('{') ? JSON.parse(text).error.type : undefined };
  };
  const bearer = (key?: string) => ({ Authorization: `Bearer ${key}` });
  const student = async (email: string, plan: string | null = null) => {
    const h = await signIn(email, false);
    db.addMember(id(email), 'test', { type: 'student', course: 'CCA', ends_at: Math.floor(Date.now() / 1000) + 3600, plan });
    return h;
  };
  return { ...portal, makeKey, ask, bearer, student };
}

test('a student makes a key and uses it; the key itself is never stored', async () => {
  const { db, page, makeKey, ask, bearer, student, id } = await setup();
  const h = await student('stu@x.org');
  const html = await page(h, '/api-keys');
  assert.match(html, /Decision model/);
  assert.doesNotMatch(html, /Whisper/, 'not a service for students');
  assert.match(html, /v1\/systemone/, 'an example in R');
  const key = await makeKey(h, 'decide');
  assert.ok(key);
  assert.doesNotMatch(await page(h, '/api-keys'), new RegExp(key!), 'shown once');
  assert.ok(!JSON.stringify(db.apiKeysOf(id('stu@x.org'))).includes(key!));

  const ok = await ask('decide', '/v1/systemone', bearer(key));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('X-Auth-Request-User'), 'stu@x.org', 'the service gets the account, as with a login');
  assert.deepEqual([ok.headers.get('X-RateLimit-Limit'), ok.headers.get('X-RateLimit-Remaining')], ['2', '1']);
});

test('what a key does not open', async () => {
  const { ask, bearer, makeKey, student } = await setup();
  const h = await student('stu@x.org');
  const key = await makeKey(h, 'decide');
  assert.deepEqual([(await ask('decide', '/v1/systemone')).status, (await ask('decide', '/v1/systemone')).error], [401, 'api_key_required']);
  assert.equal((await ask('decide', '/v1/systemone', h)).status, 401, 'an API without a website: a login is not enough (and has no limits)');
  assert.equal((await ask('decide', '/v1/systemone', bearer(`lab_${'x'.repeat(43)}`))).error, 'invalid_api_key');
  for (const path of ['/', '/v1/other', '/v1/systemone/', '/v1//systemone', '/v1/x/../systemone', '/v1/%73ystemone'])
    assert.equal((await ask('decide', path, bearer(key))).status, 403, path);
  assert.equal((await ask('decide', '/v1/systemone?x=/../', bearer(key))).status, 200, 'the query is not part of the path');
  assert.equal((await ask('notes', '/', bearer(key))).status, 403, 'a service without an API');
  assert.equal((await ask('notes', '/', { ...h, ...bearer(key) })).status, 403, 'also with a login cookie: a key is judged as a key');
  assert.equal(await makeKey(h, 'whisper'), undefined, 'no key for a service for lab members');
});

test('a second factor, for a service that requires it: the key has to be made with one', async () => {
  const { ask, bearer, makeKey, signIn, db, id } = await setup();
  const plain = await signIn('member@x.org', false);
  db.addMember(id('member@x.org'), 'test');
  assert.equal(await makeKey(plain, 'whisper'), undefined);
  const withoutMfa = await makeKey(plain, 'decide');
  const key = await makeKey(await signIn('member@x.org'), 'whisper');
  assert.equal((await ask('whisper', '/api/transcribe', bearer(key))).status, 200);
  assert.equal((await ask('whisper', '/admin', bearer(key))).status, 403);
  assert.equal((await ask('whisper', '/api/transcribe', bearer(withoutMfa))).error, 'not_allowed', 'made for another service');
  assert.equal((await ask('whisper', '/api/transcribe')).status, 401, 'a script without a key: an answer it can read');
  assert.equal((await ask('whisper', '/api/transcribe', { Accept: 'text/html' })).status, 302, 'a browser: the login');
  assert.equal((await ask('whisper', '/')).status, 302);
});

test('a key stops working: revoked, removed from the lab, or the end date has passed', async () => {
  const { ask, bearer, makeKey, student, post, signIn, db, id } = await setup();
  const boss = await signIn('boss@x.org');
  const h = await student('stu@x.org', 'large');
  const status = async (key?: string) => (await ask('decide', '/v1/systemone', bearer(key))).status;
  const [a, b] = [await makeKey(h, 'decide'), await makeKey(h, 'decide')];
  const other = await student('other@x.org');
  const keyId = db.apiKeysOf(id('stu@x.org')).find((k) => a!.endsWith(k.hint.slice(-4)))!.id;
  await post(other, '/api-keys/revoke', { id: keyId });
  assert.equal(await status(a), 200, "not someone else's key");
  await post(h, '/api-keys/revoke', { id: keyId });
  assert.deepEqual([await status(a), await status(b)], [401, 200]);

  const place = db.placeOf(id('stu@x.org'))!;
  db.addMember(id('stu@x.org'), 'test', { ...place, ends_at: 1 });
  assert.equal(await status(b), 403, 'the course is over');
  assert.match(await (await post(h, '/api-keys', { name: 'x', service: 'decide', days: '90' })).text(), /Request membership/);
  db.addMember(id('stu@x.org'), 'test', place);
  assert.equal(await status(b), 200);
  await post(boss, '/admin/members/remove', { iss: 'dev', sub: 'stu@x.org' });
  db.addMember(id('stu@x.org'), 'test', place);
  assert.equal(await status(b), 401, 'removed: the keys are gone, also after coming back');
});

test('the limits: 429 with Retry-After, together for all keys, by plan', async () => {
  const { ask, bearer, makeKey, student, db, id, signIn, post, page } = await setup();
  const h = await student('stu@x.org');
  const [a, b] = [await makeKey(h, 'decide'), await makeKey(h, 'decide')];
  assert.equal((await ask('decide', '/v1/systemone', bearer(a))).status, 200);
  assert.equal((await ask('decide', '/v1/systemone', bearer(b))).status, 200);
  const over = await ask('decide', '/v1/systemone', bearer(b));
  assert.deepEqual([over.status, over.error, over.headers.get('X-RateLimit-Remaining')], [429, 'rate_limit_exceeded', '0']);
  const wait = Number(over.headers.get('Retry-After'));
  assert.ok(wait >= 1 && wait <= 60, String(wait));
  assert.deepEqual({ ...db.usageOn(id('stu@x.org'), dayOf())[0] }, { service: 'decide', requests: 2, refused: 1 });

  // An admin gives a larger plan
  const boss = await signIn('boss@x.org');
  const ends = dayOf(Math.floor(Date.now() / 1000) + 86400);
  await post(boss, '/admin/members/person', { iss: 'dev', sub: 'stu@x.org', type: 'student', course: 'CCA', ends, plan: 'large' });
  assert.equal((await ask('decide', '/v1/systemone', bearer(a))).headers.get('X-RateLimit-Limit'), '100');
  const person = await page(boss, '/admin/members/person?iss=dev&sub=stu%40x.org');
  assert.match(person, /2 keys/);
  assert.match(person, /<td>decide<\/td><td>3<\/td><td>1<\/td>/);
});

test('making keys: a recent login, a name, a service, and at most 10', async () => {
  const { makeKey, student, post, db, id, app } = await setup();
  const h = await student('stu@x.org');
  for (const [body, problem] of [
    [{ name: '', service: 'decide', days: '90' }, /Give the key a name/],
    [{ name: 'x', days: '90' }, /Choose at least one service/],
    [{ name: 'x', service: 'decide', days: '99999' }, /how long/],
  ] as const) assert.match(await (await post(h, '/api-keys', body)).text(), problem);
  for (let i = 0; i < 10; i++) assert.ok(await makeKey(h, 'decide'));
  assert.equal(await makeKey(h, 'decide'), undefined, 'the eleventh');
  assert.equal(db.apiKeysOf(id('stu@x.org')).length, 10);
  const foreign = await app.request('/api-keys', { method: 'POST', headers: { ...h, Origin: 'https://evil.example', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=x&service=decide&days=90' });
  assert.equal(foreign.status, 403, 'not from another site');

  const { makeKey: later, student: s2, db: db2 } = await setup();
  const old = await s2('old@x.org');
  (db2 as any).db.exec('UPDATE sessions SET auth_at = auth_at - 7200');
  assert.equal(await later(old, 'decide'), undefined, 'signed in two hours ago: sign in again first');
});

test('counting: per minute from the first request, per day until midnight', () => {
  const db = new Db(':memory:');
  const id = { iss: 'i', sub: 's' };
  let t = new Date(2027, 1, 1, 12, 0, 0).getTime();
  const limiter = new RateLimiter(db, () => t);
  const take = (service = 'a') => limiter.take(id, service, { perMinute: 2, perDay: 3 });
  assert.deepEqual([take().allowed, take().allowed, take().allowed], [true, true, false]);
  assert.equal(take('b').allowed, true, 'every service has its own count');
  t += 45_000;
  assert.equal(take().reset, 15);
  t += 15_000;
  const last = take();
  assert.deepEqual([last.allowed, last.period, last.remaining], [true, 'day', 0]);
  const over = take();
  assert.deepEqual([over.allowed, over.period, over.reset], [false, 'day', 12 * 3600 - 60]);
  t = new Date(2027, 1, 2, 0, 0, 1).getTime();
  assert.equal(take().allowed, true, 'a new day');
  assert.equal(new RateLimiter(db, () => t).take(id, 'a', { perMinute: 9, perDay: 1 }).allowed, false, 'the day survives a restart');
  assert.equal(secondsUntilMidnight(new Date(2027, 1, 1, 23, 59, 59, 500)), 1);
});

test('plans: defaults for students and lab members, and what is refused', () => {
  const base = SERVICES.slice(0, SERVICES.indexOf('plans:'));
  const services = parseServices(base, 'lab.example.org');
  assert.deepEqual(parsePlans(base, services).map((p) => [p.id, p.perMinute, p.perDay]), [['student', 60, 5000], ['member', 120, 20000]]);
  const plans = parsePlans(SERVICES, services);
  assert.deepEqual(plans.find((p) => p.id === 'large')!.services.whisper, { perMinute: 1, perDay: 1000 });
  assert.equal(plans.find((p) => p.id === 'student')!.name, 'Student');
  for (const bad of [
    'large: {per_minute: 1}', 'large: {per_minute: 0, per_day: 5}', 'large: {per_minute: 1.5, per_day: 5}', 'large: {per_minute: "10", per_day: 5}',
    'Big One: {per_minute: 1, per_day: 1}', 'large: {per_minute: 1, per_day: 1, typo: 1}', 'large: {per_minute: 1, per_day: 1, services: {notes: {per_minute: 1}}}',
  ]) assert.throws(() => parsePlans(`${base}plans:\n  ${bad}\n`, services), undefined, bad);
});

test('the key in a header, and the paths of an API', () => {
  assert.equal(keyFrom('Bearer lab_abc'), 'lab_abc');
  assert.equal(keyFrom('bearer  lab_abc '), 'lab_abc');
  for (const other of [undefined, '', 'Bearer sk-abc', 'Basic lab_abc', 'lab_abc']) assert.equal(keyFrom(other), undefined);
  const [, whisper] = parseServices(SERVICES.slice(0, SERVICES.indexOf('plans:')), 'x.org');
  assert.ok(isApiPath(whisper, '/api/') && isApiPath(whisper, '/api/a/b.txt?q=1'));
  for (const bad of ['/api', '/apis', '/api/../admin', '/api/..', '/api/./x', '/api/..;/admin', '/api//x', '/api/%2e%2e/admin', '/api/\\..\\admin', 'api/x', ''])
    assert.equal(isApiPath(whisper, bad), false, bad);
});
