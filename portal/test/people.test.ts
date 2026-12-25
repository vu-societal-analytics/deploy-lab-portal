// Students and lab members: invitations, requests, end dates, and what each sees; the public overview; the advice about
// two-factor sign-in; the upgrade from v0.2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { devPortal } from './helpers.ts';
import { Db, dayOf } from '../src/db.ts';
import { endOfDay } from '../src/routes/admin.tsx';

const inDays = (n: number) => dayOf(Math.floor(Date.now() / 1000) + n * 86400);
const SERVICES = `services:
  course:
    name: Course tool
    upstream: 127.0.0.1:1
    access: students
  whisper:
    name: Whisper
    upstream: 127.0.0.1:2
    access: members
    mfa: required
  tool:
    name: Admin tool
    upstream: 127.0.0.1:3
    access: admins
  chat:
    name: Open chat
    upstream: 127.0.0.1:4
    access: public
  hidden:
    name: Hidden thing
    upstream: 127.0.0.1:5
    show: false
`;

test('the overview is for everyone, with what each service needs', async () => {
  const { page, signIn, db, id } = devPortal(SERVICES, { SIGN_IN_HINT: 'Use your Google account.' });
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const anon = text(await page({}, '/'));
  assert.match(anon, /Use your Google account\./);
  assert.match(anon, /Course tool Sign in required/);
  assert.match(anon, /Whisper Sign in required · For lab members · Second factor required/);
  assert.match(anon, /Open chat (?!Sign)/);
  assert.doesNotMatch(anon, /Admin tool|Hidden thing/, 'not the services for admins, nor what is hidden');

  const h = await signIn('stu@x.org', false);
  assert.match(text(await page(h, '/')), /Request membership.*Course tool/, 'signed in, not in the lab: how to join, and the services');
  db.addMember(id('stu@x.org'), 'test', { type: 'student', course: null, ends_at: null, plan: null });
  const student = text(await page(h, '/'));
  assert.doesNotMatch(student, /Sign in required|Request membership/);
  assert.match(student, /Whisper For lab members/);
  assert.match(text(await page(h, '/access?service=whisper')), /Whisper is only for lab members/);
  assert.match(text(await page(await signIn('boss@x.org'), '/')), /Admin tool/);
});

test('two-factor sign-in: advice that can be closed, not a wall', async () => {
  const { page, signIn, post, db, id } = devPortal(SERVICES);
  const h = await signIn('a@x.org', false);
  assert.doesNotMatch(await page(h, '/'), /Recommended/, 'first things first: joining the lab');
  db.addMember(id('a@x.org'), 'test');
  assert.match(await page(h, '/'), /Recommended: two-factor sign-in/);
  await post(h, '/two-factor/later');
  assert.doesNotMatch(await page(h, '/'), /Recommended/);
  assert.match(await page(h, '/two-factor'), /belongs to your <strong>lab account/);
  assert.doesNotMatch(await page(await signIn('boss@x.org'), '/'), /Recommended/);
  assert.match(await page(h, '/mfa?rd=http%3A%2F%2Flocalhost%3A3000%2F&retried=1'), /your account has none yet/);
});

test('inviting students: a course and an end date; again for the next course; never less for a lab member', async () => {
  const { signIn, post, db, id, sent, page } = devPortal(SERVICES);
  const boss = await signIn('boss@x.org');
  const invite = async (body: Record<string, string>) => (await post(boss, '/admin/invitations', body)).headers.get('location')!;
  const student = { type: 'student', course: 'Content analysis', ends: inDays(30) };
  assert.match(await invite({ email: 's@x.org', name: 'Stu', ...student, ends: '' }), /note=no-end/);
  assert.match(await invite({ email: 's@x.org', name: 'Stu', ...student, ends: inDays(-1) }), /note=no-end/);
  assert.match(await invite({ email: 's@x.org', name: 'Stu', ...student }), /note=invited/);
  assert.match(sent.at(-1)!.text, new RegExp(`as a student \\(Content analysis\\), until ${inDays(30)}`));
  await signIn('s@x.org', false);
  assert.equal(db.typeOf(id('s@x.org')), 'student');
  assert.equal(db.placeOf(id('s@x.org'))!.ends_at, endOfDay(inDays(30)));

  assert.match(await invite({ email: 's@x.org', name: 'Stu', ...student, course: 'Thesis', ends: inDays(90) }), /note=updated/);
  assert.equal(db.placeOf(id('s@x.org'))!.course, 'Thesis');
  assert.match(await invite({ email: 's@x.org', name: 'Stu', type: 'member' }), /note=updated/);
  assert.deepEqual({ ...db.placeOf(id('s@x.org')) }, { type: 'member', course: null, ends_at: null, plan: null });
  assert.match(await invite({ email: 's@x.org', name: 'Stu', ...student }), /note=already-member/);

  // An invitation as student that was still open when they became a lab member
  await invite({ email: 'late@x.org', name: 'L', ...student });
  db.upsertUser(id('late@x.org'), 'late@x.org', true);
  db.addMember(id('late@x.org'), 'test');
  await signIn('late@x.org');
  assert.equal(db.typeOf(id('late@x.org')), 'member');

  const batch = await post(boss, '/admin/invitations/batch', { list: 'a@x.org\nb@x.org\ns@x.org\nnope', ...student });
  assert.match(decodeURIComponent(batch.headers.get('location')!), /counts=2,0,0,1,1/);
  await signIn('a@x.org');
  assert.deepEqual(db.members('content', 1, 'student').rows.map((m) => m.email), ['a@x.org'], 'found by course and type');
  assert.match(await page(boss, '/admin/members?type=student'), /Content analysis, until/);
});

test('after the end date: no access, and a way to come back', async () => {
  const { signIn, post, db, id, page } = devPortal(SERVICES);
  const boss = await signIn('boss@x.org');
  const h = await signIn('s@x.org');
  db.addMember(id('s@x.org'), 'test', { type: 'student', course: 'CCA', ends_at: 1000, plan: 'student' });
  assert.equal(db.isMember(id('s@x.org')), false);
  const html = await page(h, '/');
  assert.match(html, /Your access to the lab ended on 1970-01-01/);
  await post(h, '/request', { name: 'Stu', message: 'Another course' });
  const [request] = db.pendingRequests();
  assert.match((await post(boss, `/admin/requests/${request.id}/approve`, { type: 'student', ends: '2020-01-01' })).headers.get('location')!, /no-end/);
  assert.equal(db.pendingRequests().length, 1, 'still waiting');
  await post(boss, `/admin/requests/${request.id}/approve`, { type: 'student', course: 'Next', ends: inDays(10) });
  assert.equal(db.typeOf(id('s@x.org')), 'student');
  assert.equal(db.pendingRequests().length, 0);
});

test('changing a person: from student to lab member, a plan; an admin stays a lab member', async () => {
  const { signIn, post, db, id } = devPortal(SERVICES);
  const boss = await signIn('boss@x.org');
  await signIn('s@x.org');
  db.addMember(id('s@x.org'), 'test', { type: 'student', course: 'CCA', ends_at: 5e9, plan: null });
  await post(boss, '/admin/members/person', { iss: 'dev', sub: 's@x.org', type: 'member', plan: 'nonsense' });
  assert.deepEqual({ ...db.placeOf(id('s@x.org')) }, { type: 'member', course: null, ends_at: null, plan: null });
  await post(boss, '/admin/members/person', { iss: 'dev', sub: 'boss@x.org', type: 'student', ends: inDays(1), plan: 'student' });
  assert.deepEqual({ ...db.placeOf(id('boss@x.org')) }, { type: 'member', course: null, ends_at: null, plan: 'student' });
  const plain = await signIn('boss@x.org', false);
  const res = await post(plain, '/admin/members/person', { iss: 'dev', sub: 's@x.org', type: 'student', ends: inDays(1) });
  assert.match(res.headers.get('location')!, /step_up=1/, 'admin changes always need a second factor');
  assert.equal(db.typeOf(id('s@x.org')), 'member');
});

test('days: only real ones, in the future', () => {
  assert.ok(endOfDay(inDays(0)), 'until the end of today');
  for (const bad of ['', '2020-01-01', '2099-02-30', '2099-13-01', 'tomorrow']) assert.equal(endOfDay(bad), undefined, bad);
});

test('a database of v0.2.0 (version 4): everyone stays, as lab members, and signed in', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'portal-v020-')), 'portal.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE users (iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL, email_verified INTEGER NOT NULL, name TEXT,
      first_login INTEGER NOT NULL, last_login INTEGER NOT NULL, institution TEXT, department TEXT, PRIMARY KEY (iss, sub));
    CREATE TABLE members (iss TEXT NOT NULL, sub TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL,
      PRIMARY KEY (iss, sub), FOREIGN KEY (iss, sub) REFERENCES users (iss, sub));
    CREATE TABLE invitations (email TEXT PRIMARY KEY, name TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL,
      email_verified INTEGER NOT NULL, has_mfa INTEGER NOT NULL, auth_at INTEGER NOT NULL, step_up_at INTEGER NOT NULL, id_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL, checked_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE logins (state TEXT PRIMARY KEY, nonce TEXT NOT NULL, verifier TEXT NOT NULL, rd TEXT NOT NULL,
      step_up INTEGER NOT NULL, created_at INTEGER NOT NULL);
    INSERT INTO users VALUES ('i', 's', 'a@x.org', 1, 'Anne', 1, 1, 'VU', NULL);
    INSERT INTO members VALUES ('i', 's', 'admin', 1);
    INSERT INTO invitations VALUES ('b@x.org', 'Bo', 'admin', 1);
    INSERT INTO sessions VALUES ('h', 'i', 's', 'a@x.org', 1, 0, 1, 1, 't', 'r', 1, 1, 1);
    PRAGMA user_version = 4;`);
  old.close();
  const db = new Db(file);
  const id = { iss: 'i', sub: 's' };
  assert.deepEqual({ ...db.placeOf(id) }, { type: 'member', course: null, ends_at: null, plan: null });
  assert.equal(db.getInvitation('b@x.org')?.type, 'member');
  assert.equal(db.getSession('h')?.refresh_token, 'r');
  assert.equal(db.getUser(id)?.mfa_advice_off, 0);
  db.insertLogin({ state: 's', nonce: 'n', verifier: 'v', rd: 'r', step_up: 0, created_at: Math.floor(Date.now() / 1000), stage: 'offline', first: '{}' });
  assert.equal(db.takeLogin('s')?.stage, 'offline');
  assert.doesNotThrow(() => new Db(file), 'and it opens again');
});

// What the security review of this version found
test('an address that is not verified: never joins the lab by it, and no service receives it', async () => {
  const { app, signIn, post, page, db, id, sent } = devPortal(SERVICES);
  const boss = await signIn('boss@x.org');
  const s = await signIn('s@x.org');
  db.addMember(id('s@x.org'), 'test', { type: 'student', course: null, ends_at: endOfDay(inDays(30))!, plan: null });
  const auth = () => app.request('/auth', { headers: { ...s, 'X-Forwarded-Host': 'course.localhost', 'X-Forwarded-Uri': '/' } });
  assert.equal((await auth()).headers.get('X-Auth-Request-Email'), 's@x.org');

  // A student who types the professor's address at the provider
  db.updateUser(id('s@x.org'), 'prof@x.org', false);
  assert.equal((await auth()).status, 200);
  assert.equal((await auth()).headers.get('X-Auth-Request-User'), 's@x.org');
  assert.equal((await auth()).headers.get('X-Auth-Request-Email'), null);
  const invited = await post(boss, '/admin/invitations', { email: 'prof@x.org', name: 'Prof', type: 'member' });
  assert.match(invited.headers.get('location')!, /note=invited/);
  assert.equal(db.typeOf(id('s@x.org')), 'student');
  assert.equal(sent.at(-1)!.to[0], 'prof@x.org');

  // The same after requesting membership
  const r = await signIn('r@x.org');
  await post(r, '/request', { name: 'R', message: 'please' });
  db.updateUser(id('r@x.org'), 'dean@x.org', false);
  assert.match(await page(boss, '/admin'), /not verified: changed since the request/);
  const request = db.pendingRequests()[0];
  assert.match((await post(boss, `/admin/requests/${request.id}/approve`)).headers.get('location')!, /note=not-verified/);
  assert.equal(db.isMember(id('r@x.org')), false);
  db.updateUser(id('r@x.org'), 'dean@x.org', true);
  await post(boss, `/admin/requests/${request.id}/approve`);
  assert.equal(db.isMember(id('r@x.org')), true);
});

test('a large request is refused before it is read into memory', async () => {
  const { app } = devPortal(SERVICES);
  const large = (path: string) => {
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (sent >= 50) return controller.close();
        sent++;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(97));
      },
    });
    const request = new Request(`http://localhost:3000${path}`, {
      method: 'POST', body, duplex: 'half', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/x-www-form-urlencoded' },
    } as RequestInit);
    return Promise.resolve(app.request(request)).then((res) => ({ status: res.status, megabytes: sent }));
  };
  for (const path of ['/admin/members/person', '/login', '/profile', '/request']) {
    const { status, megabytes } = await large(path);
    assert.ok(megabytes < 5, `${path}: read ${megabytes} MB, status ${status}`);
  }
});

test('hidden services and services for admins are not named to others', async () => {
  const { page, signIn, db, id } = devPortal(SERVICES);
  const a = await signIn('a@x.org');
  for (const h of [{}, a]) for (const service of ['hidden', 'tool']) assert.doesNotMatch(await page(h, `/unavailable?service=${service}`), /Hidden thing|Admin tool/);
  assert.match(await page({}, '/unavailable?service=course'), /Course tool/);
  db.addMember(id('a@x.org'), 'test');
  assert.match(await page(a, '/unavailable?service=hidden'), /Hidden thing/);
  assert.doesNotMatch(await page(a, '/unavailable?service=tool'), /Admin tool/);
  assert.match(await page(await signIn('boss@x.org'), '/unavailable?service=tool'), /Admin tool/);
});
