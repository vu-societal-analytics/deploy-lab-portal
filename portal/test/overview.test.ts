// The overview: cards for the services and links, who sees which links, and the icons
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configWith } from './helpers.ts';
import { createApp, DEV_ISSUER } from '../src/app.tsx';
import { Db } from '../src/db.ts';
import { Settings } from '../src/settings.ts';
import { Mail } from '../src/mail.ts';

function setup(services: string) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-overview-'));
  mkdirSync(join(dir, 'icons'));
  writeFileSync(join(dir, 'icons', 'notes.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(dir, 'services.yml'), services);
  writeFileSync(join(dir, 'admins.yml'), 'admins:\n  admin@example.org: Admin\n');
  const cfg = configWith({ AUTH_DEV_MODE: 'true', SERVICES_FILE: join(dir, 'services.yml'), ADMINS_FILE: join(dir, 'admins.yml') });
  const db = new Db(':memory:');
  const settings = new Settings(cfg.servicesFile, cfg.adminsFile, cfg.labDomain);
  const app = createApp({ cfg, db, settings, issuer: DEV_ISSUER, mail: new Mail(cfg, db, () => []) });
  const signIn = async (email: string) => {
    const res = await app.request('/login', { method: 'POST', headers: { Origin: cfg.portalUrl, 'Content-Type': 'application/x-www-form-urlencoded' }, body: `email=${encodeURIComponent(email)}` });
    return { Cookie: res.headers.get('set-cookie')!.split(';')[0] };
  };
  return { app, signIn };
}

const SERVICES = `services:
  notes:
    name: Notes
    upstream: 127.0.0.1:9001
    mfa: optional
    icon: notes.svg
links:
  amcat:
    name: AmCAT
    url: https://amcat.example.org
    show: everyone
  wiki:
    name: Lab wiki
    url: https://wiki.example.org
`;

test('the overview: services and links as cards; links for everyone also before signing in', async () => {
  const { app, signIn } = setup(SERVICES);
  const welcome = await (await app.request('/')).text();
  assert.match(welcome, /AmCAT/, 'show: everyone: on the welcome page');
  assert.doesNotMatch(welcome, /Lab wiki/, 'members only: not before signing in');

  const admin = await (await app.request('/', { headers: await signIn('admin@example.org') })).text();
  assert.match(admin, /<img class="icon" src="\/icons\/notes\.svg"/, 'the icon');
  assert.match(admin, /href="https:\/\/amcat\.example\.org\/"/);
  assert.match(admin, /Lab wiki/, 'members see all links');
  assert.match(admin, /Elsewhere: wiki\.example\.org/);
  assert.match(admin, /class="icon letter c\d"[^>]*>A</, 'no icon: the first letter');

  const nonMember = await (await app.request('/', { headers: await signIn('someone@example.org') })).text();
  assert.match(nonMember, /AmCAT/, 'not a member: the links for everyone');
  assert.doesNotMatch(nonMember, /Lab wiki/);
});

test('icons: only files from config/icons/, as images that never run', async () => {
  const { app } = setup(SERVICES);
  const res = await app.request('/icons/notes.svg');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml');
  assert.match(res.headers.get('content-security-policy')!, /sandbox/);
  for (const bad of ['/icons/..%2Fservices.yml', '/icons/missing.svg', '/icons/notes.exe', '/icons/.hidden.svg'])
    assert.equal((await app.request(bad)).status, 404, bad);
});

test('an icon that is not in config/icons/: the settings are refused', () => {
  assert.throws(() => setup(SERVICES.replace('icon: notes.svg', 'icon: missing.svg')), /icon missing\.svg is not in/);
});
