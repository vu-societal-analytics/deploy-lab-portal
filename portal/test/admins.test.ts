// Admins in the database: ADMIN_EMAIL for the first, the Admins tab for the rest, admins.yml moved once;
// the admin tabs with pages and search; the profile; the database upgrade from v0.1.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configWith } from './helpers.ts';
import { createApp, DEV_ISSUER } from '../src/app.tsx';
import { Db, PAGE_SIZE } from '../src/db.ts';
import { Settings } from '../src/settings.ts';
import { Mail } from '../src/mail.ts';
import { checkAdmins, migrateAdminsFile } from '../src/admins.ts';

/** The portal in development mode (sign in as anyone; with mfa=on, admin changes are allowed at once) */
function setup(vars: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-admins-'));
  writeFileSync(join(dir, 'services.yml'), 'services: {}\n');
  const cfg = configWith({ AUTH_DEV_MODE: 'true', SERVICES_FILE: join(dir, 'services.yml'), ADMIN_EMAIL: 'boss@x.org', ...vars });
  const db = new Db(':memory:');
  const sent: { to: string[]; subject: string }[] = [];
  const mail = new Mail(cfg, db, () => db.notifiedAdminEmails());
  (mail as any).send = async (to: string[], subject: string) => void sent.push({ to, subject });
  const app = createApp({ cfg, db, settings: new Settings(cfg.servicesFile, cfg.labDomain), issuer: DEV_ISSUER, mail });
  const form = (body: Record<string, string>) => ({
    method: 'POST',
    headers: { Origin: cfg.portalUrl, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  const signIn = async (email: string) => {
    const res = await app.request('/login', form({ email, mfa: 'on' }));
    return { Cookie: res.headers.get('set-cookie')!.split(';')[0] };
  };
  const post = async (h: Record<string, string>, path: string, body: Record<string, string> = {}) => {
    const r = form(body);
    return app.request(path, { ...r, headers: { ...r.headers, ...h } });
  };
  const page = async (h: Record<string, string>, path: string) => (await app.request(path, { headers: h })).text();
  const id = (email: string) => ({ iss: DEV_ISSUER, sub: email });
  return { app, db, sent, signIn, post, page, id };
}

test('the first admin: ADMIN_EMAIL, only while there are no admins', async () => {
  const { db, signIn, sent } = setup();
  await signIn('someone@x.org');
  assert.equal(db.admins().length, 0, 'another address: no admin');
  await signIn('boss@x.org');
  assert.deepEqual(db.admins().map((a) => a.sub), ['boss@x.org']);
  assert.ok(db.isMember({ iss: DEV_ISSUER, sub: 'boss@x.org' }), 'admins are members');
  assert.deepEqual(sent.at(-1), { to: ['boss@x.org'], subject: 'Lab admins changed' });
  assert.throws(() => checkAdmins(new Db(':memory:'), ''), /ADMIN_EMAIL/, 'no admins and no ADMIN_EMAIL: refused');
  assert.doesNotThrow(() => checkAdmins(db, ''), 'once there are admins, ADMIN_EMAIL is not needed');
});

test('admins: added by email (at once, or at the first sign-in), every change emailed to all admins', async () => {
  const { db, signIn, post, page, sent, id } = setup();
  const boss = await signIn('boss@x.org');
  await signIn('known@x.org');
  let res = await post(boss, '/admin/admins/invite', { email: 'Known@x.org' });
  assert.match(res.headers.get('location')!, /note=admin-added/);
  assert.ok(db.isAdmin(id('known@x.org')), 'signed in before: admin at once');
  assert.deepEqual(sent.at(-1)?.to.sort(), ['boss@x.org', 'known@x.org'], 'all admins hear of it');

  res = await post(boss, '/admin/admins/invite', { email: 'new@x.org' });
  assert.match(res.headers.get('location')!, /note=admin-invited/);
  assert.ok(sent.some((m) => m.to[0] === 'new@x.org' && /admin/.test(m.subject)), 'the invitation');
  assert.match(await page(boss, '/admin/admins'), /new@x\.org/, 'listed as invited');
  await signIn('new@x.org');
  assert.ok(db.isAdmin(id('new@x.org')), 'an admin from the first sign-in');
  assert.equal(db.adminInvitations().length, 0);
});

test('admins: the last one stays, someone gets the request emails, an admin is removed as admin first', async () => {
  const { db, signIn, post, id } = setup();
  const boss = await signIn('boss@x.org');
  let res = await post(boss, '/admin/admins/remove', { iss: DEV_ISSUER, sub: 'boss@x.org' });
  assert.match(res.headers.get('location')!, /note=last-admin/);
  res = await post(boss, '/admin/admins/notify', { iss: DEV_ISSUER, sub: 'boss@x.org', notify: '0' });
  assert.match(res.headers.get('location')!, /note=last-notify/);
  assert.deepEqual(db.notifiedAdminEmails(), ['boss@x.org']);

  await signIn('second@x.org');
  await post(boss, '/admin/admins/invite', { email: 'second@x.org' });
  await post(boss, '/admin/admins/notify', { iss: DEV_ISSUER, sub: 'boss@x.org', notify: '0' });
  assert.deepEqual(db.notifiedAdminEmails(), ['second@x.org'], 'only who chose to get them');
  res = await post(boss, '/admin/members/remove', { iss: DEV_ISSUER, sub: 'second@x.org' });
  assert.match(res.headers.get('location')!, /note=is-admin/, 'an admin is not removed as member');
  res = await post(boss, '/admin/admins/remove', { iss: DEV_ISSUER, sub: 'second@x.org' });
  assert.match(res.headers.get('location')!, /note=last-notify/, 'not the only one who gets the request emails');
  await post(boss, '/admin/admins/notify', { iss: DEV_ISSUER, sub: 'boss@x.org', notify: '1' });
  await post(boss, '/admin/admins/remove', { iss: DEV_ISSUER, sub: 'second@x.org' });
  assert.equal(db.isAdmin(id('second@x.org')), false);
  assert.ok(db.isMember(id('second@x.org')), 'they stay a member');
});

test('admin changes need a recent login with a second factor; the tabs are only for admins', async () => {
  const { app, signIn, post, page } = setup();
  await signIn('boss@x.org');
  const res = await app.request('/login', {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'email=boss%40x.org',
  });
  const noMfa = { Cookie: res.headers.get('set-cookie')!.split(';')[0] };
  const r = await post(noMfa, '/admin/admins/invite', { email: 'x@x.org' });
  assert.match(r.headers.get('location')!, /step_up=1/);
  assert.match(await page(noMfa, '/admin/admins'), /Sign in again/);
  const other = await signIn('other@x.org');
  for (const tab of ['/admin', '/admin/invite', '/admin/members', '/admin/admins', '/admin/log'])
    assert.equal((await app.request(tab, { headers: other })).status, 403, tab);
});

test('members: search, and pages of 50; the log in pages too', async () => {
  const { db, signIn, page } = setup();
  const boss = await signIn('boss@x.org');
  for (let i = 0; i < PAGE_SIZE + 5; i++) {
    const p = { iss: DEV_ISSUER, sub: `m${i}` };
    db.upsertUser(p, `m${i}@x.org`, true, `Member ${String(i).padStart(2, '0')}`);
    db.setProfile(p, { institution: i === 7 ? 'Utrecht University' : 'VU', department: '' });
    db.addMember(p, 'test');
    db.log('test', 'added', `m${i}@x.org`);
  }
  assert.equal(db.members().rows.length, PAGE_SIZE);
  assert.equal(db.members('', 2).rows.length, 6, '55 members and boss: the second page');
  assert.deepEqual(db.members('utrecht').rows.map((m) => m.email), ['m7@x.org'], 'search by institution');
  assert.equal(db.members('100%').total, 0, 'search text is text, not a pattern');
  const html = await page(boss, '/admin/members?page=2');
  assert.match(html, /Page 2 of 2/);
  assert.match(await page(boss, '/admin/members?q=utrecht'), /Utrecht University/);
  assert.match(await page(boss, '/admin/log'), /Page 1 of 2/);
});

test('the profile: institution and department, also on the request form, shown to admins', async () => {
  const { db, signIn, post, page, id } = setup();
  const boss = await signIn('boss@x.org');
  const anne = await signIn('anne@x.org');
  await post(anne, '/request', { name: 'Anne', institution: 'VU Amsterdam', department: 'Communication Science', message: 'hi' });
  assert.equal(db.getUser(id('anne@x.org'))?.institution, 'VU Amsterdam');
  assert.match(await page(boss, '/admin'), /Communication Science, VU Amsterdam/, 'with the request');
  await post(anne, '/profile', { institution: '  UvA  ', department: '' });
  const u = db.getUser(id('anne@x.org'))!;
  assert.deepEqual([u.institution, u.department], ['UvA', null], 'both optional');
  const html = await page(anne, '/profile');
  assert.match(html, /value="UvA"/);
  assert.match(html, /Account ID: <code>anne@x\.org<\/code>/);
  assert.match(html, /<details class="usermenu"><summary>Anne<\/summary>/, 'the user menu, with the name');
});

test('admins.yml (v0.1.1): moved into the database once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-yml-'));
  const file = join(dir, 'admins.yml');
  writeFileSync(file, 'admins:\n  0b6c7e1a-55c4-4f5e-9d3b-1e2f3a4b5c6d: Jane Doe\n');
  const db = new Db(':memory:');
  assert.equal(migrateAdminsFile(db, file, 'https://id.example.org'), 1);
  assert.ok(db.isAdmin({ iss: 'https://id.example.org', sub: '0b6c7e1a-55c4-4f5e-9d3b-1e2f3a4b5c6d' }));
  assert.equal(migrateAdminsFile(db, file, 'https://id.example.org'), 0, 'only once');
  assert.equal(migrateAdminsFile(new Db(':memory:'), join(dir, 'missing.yml'), 'x'), 0, 'no file: nothing');
});

test('a database of v0.1.1 (version 3): institution, department and the admins added, the rest stays', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'portal-v011-')), 'portal.db');
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE users (iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL, email_verified INTEGER NOT NULL, name TEXT,
      first_login INTEGER NOT NULL, last_login INTEGER NOT NULL, PRIMARY KEY (iss, sub));
    CREATE TABLE members (iss TEXT NOT NULL, sub TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (iss, sub));
    CREATE TABLE sessions (id TEXT PRIMARY KEY, iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL,
      email_verified INTEGER NOT NULL, has_mfa INTEGER NOT NULL, auth_at INTEGER NOT NULL, step_up_at INTEGER NOT NULL, id_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL, checked_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    INSERT INTO users VALUES ('i', 's', 'a@x.org', 1, 'Anne', 1, 1);
    INSERT INTO members VALUES ('i', 's', 'admin', 1);
    INSERT INTO sessions VALUES ('h', 'i', 's', 'a@x.org', 1, 0, 1, 1, 't', 'r', 1, 1, 1);
    PRAGMA user_version = 3;`);
  old.close();
  const db = new Db(file);
  assert.equal(db.getSession('h')?.refresh_token, 'r', 'sessions stay: nobody is signed out');
  assert.ok(db.isMember({ iss: 'i', sub: 's' }));
  db.setProfile({ iss: 'i', sub: 's' }, { institution: 'VU', department: '' });
  assert.equal(db.getUser({ iss: 'i', sub: 's' })?.institution, 'VU');
  db.addAdmin({ iss: 'i', sub: 's' }, 'test');
  assert.ok(db.isAdmin({ iss: 'i', sub: 's' }));
  assert.doesNotThrow(() => new Db(file), 'and it opens again as version 4');
});

test('a new second factor: the overview offers to confirm it, without signing out; back from the account page', async () => {
  const { app, db, signIn, page, post } = setup();
  const boss = await signIn('boss@x.org');
  db.upsertUser({ iss: DEV_ISSUER, sub: 'plain@x.org' }, 'plain@x.org', true);
  db.addMember({ iss: DEV_ISSUER, sub: 'plain@x.org' }, 'test');
  const res = await app.request('/login', {
    method: 'POST',
    headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'email=plain%40x.org',
  });
  const plain = { Cookie: res.headers.get('set-cookie')!.split(';')[0] };
  const home = await page(plain, '/');
  assert.match(home, /Confirm it/);
  assert.match(home, /href="http:\/\/localhost:3000\/login\?rd=http%3A%2F%2Flocalhost%3A3000%2F&amp;step_up=1"/, 'a fresh sign-in with the second factor');
  assert.doesNotMatch(await page(boss, '/'), /Confirm it/, 'not for a sign-in with a second factor');
  assert.match(await page(plain, '/mfa?rd=http%3A%2F%2Flocalhost%3A3000%2F&retried=1'), /That sign-in didn(&#39;|')t use a second factor/);
  const back = await app.request('/callback');
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), '/', '"Back to Lab portal": the callback without a sign-in goes to the overview');
  // the switch: the only admin with request emails can't turn them off, and the page says why
  const admins = await page(boss, '/admin/admins');
  assert.match(admins, /role="switch" aria-checked="true" disabled=""/);
  assert.match(admins, /the only admin who gets them/);
  assert.match(admins, /the last admin/);
  void post;
});
