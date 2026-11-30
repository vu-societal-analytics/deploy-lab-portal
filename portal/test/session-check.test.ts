import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configWith } from './helpers.ts';
import { createApp } from '../src/app.tsx';
import { Db } from '../src/db.ts';
import { Settings } from '../src/settings.ts';
import { Mail } from '../src/mail.ts';
import type { CheckResult, Oidc } from '../src/oidc.ts';

const ISS = 'https://id.example.org/realms/idp';
const OIDC = { OIDC_HOST: ISS, OIDC_CLIENT_ID: 'lab-portal', OIDC_CLIENT_SECRET: 's', LAB_DOMAIN: 'lab.example.org' };

/** The portal with a fake provider that answers session checks with `answer` */
function setup(vars: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-check-'));
  writeFileSync(join(dir, 'services.yml'), 'services:\n  notes:\n    name: Notes\n    upstream: 127.0.0.1:9\n    mfa: optional\n');
  writeFileSync(join(dir, 'admins.yml'), 'admins:\n  someone-else: Admin\n');
  const cfg = configWith({ ...OIDC, SERVICES_FILE: join(dir, 'services.yml'), ADMINS_FILE: join(dir, 'admins.yml'), ...vars });
  const db = new Db(':memory:');
  const calls = { check: [] as string[], revoke: [] as string[] };
  const provider = { answer: { status: 'valid', refreshToken: 'rt-2' } as CheckResult, delay: 0 };
  const oidc = {
    issuer: ISS,
    check: async (rt: string) => {
      calls.check.push(rt);
      await new Promise((r) => setTimeout(r, provider.delay));
      return provider.answer;
    },
    revoke: async (rt: string) => void calls.revoke.push(rt),
    endSessionUrl: () => `${ISS}/logout`,
  } as unknown as Oidc;
  const settings = new Settings(cfg.servicesFile, cfg.adminsFile, cfg.labDomain);
  const app = createApp({ cfg, db, settings, oidc, issuer: ISS, mail: new Mail(cfg, db, () => []) });
  const t = Math.floor(Date.now() / 1000);
  /** A signed-in session, last checked `checkedAgo` seconds ago; returns its cookie */
  const signedIn = (token: string, checkedAgo: number, refreshToken = 'rt-1') => {
    db.upsertUser({ iss: ISS, sub: 'u1' }, 'u1@x.org', true);
    db.insertSession({
      id: createHash('sha256').update(token).digest('hex'), iss: ISS, sub: 'u1', email: 'u1@x.org', email_verified: 1, has_mfa: 0,
      auth_at: t, step_up_at: t, id_token: 'id', refresh_token: refreshToken, checked_at: t - checkedAgo, created_at: t, last_seen: t,
    });
    return { Cookie: `lab_session=${token}` };
  };
  const signedInAs = async (headers: Record<string, string>) => !/Sign in to use/.test(await (await app.request('/', { headers })).text());
  return { cfg, db, app, calls, provider, signedIn, signedInAs };
}

test('session check: settings', () => {
  assert.equal(setup().cfg.sessionCheck, true, 'on by default');
  assert.equal(setup().cfg.sessionCheckInterval, 300);
  assert.equal(setup({ OIDC_SESSION_CHECK: 'false' }).cfg.sessionCheck, false);
  assert.throws(() => setup({ OIDC_SESSION_CHECK: 'maybe' }), /true or false/);
  assert.equal(configWith({ AUTH_DEV_MODE: 'true', OIDC_SESSION_CHECK: 'true' }).sessionCheck, false, 'never in development mode');
});

test('session check: only when due; the provider ends the session, or keeps it when unreachable', async () => {
  const { app, calls, provider, signedIn, signedInAs, db } = setup();
  const fresh = signedIn('a', 10);
  assert.ok(await signedInAs(fresh));
  assert.equal(calls.check.length, 0, 'checked 10 s ago: no check');

  const due = signedIn('b', 400);
  assert.ok(await signedInAs(due));
  assert.deepEqual(calls.check, ['rt-1'], 'due: one check');
  const row = db.getSession(createHash('sha256').update('b').digest('hex'))!;
  assert.equal(row.refresh_token, 'rt-2', 'the new refresh token is kept');
  assert.ok(await signedInAs(due));
  assert.equal(calls.check.length, 1, 'checked just now: no new check');

  provider.answer = { status: 'unreachable', reason: 'timeout' };
  const unreachable = signedIn('c', 400);
  assert.ok(await signedInAs(unreachable), 'provider unreachable: the session stays');
  assert.ok(await signedInAs(unreachable));
  assert.equal(calls.check.length, 2, '...and the next check waits for the interval');

  provider.answer = { status: 'ended' };
  const ended = signedIn('d', 400);
  assert.equal(await signedInAs(ended), false, 'ended at the provider: signed out');
  assert.equal(db.getSession(createHash('sha256').update('d').digest('hex')), undefined, 'and the session is deleted');

  // Forward auth (Caddy) checks too
  const viaCaddy = signedIn('e', 400);
  const auth = await app.request('/auth', { headers: { ...viaCaddy, 'X-Forwarded-Host': 'notes.lab.example.org', 'X-Forwarded-Uri': '/' } });
  assert.equal(auth.status, 302, 'forward auth: sign in again');
  assert.match(auth.headers.get('location')!, /\/login\?/);
  assert.equal(calls.check.length, 4);
});

test('session check: concurrent requests share one check', async () => {
  const { calls, provider, signedIn, signedInAs } = setup();
  provider.delay = 50;
  const h = signedIn('a', 400);
  const results = await Promise.all([signedInAs(h), signedInAs(h), signedInAs(h)]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(calls.check.length, 1);
});

test('session check: sign-out and removal end the session at the provider too', async () => {
  const { app, cfg, calls, signedIn, db } = setup();
  const h = signedIn('a', 10, 'rt-a');
  const out = await app.request('/logout', { method: 'POST', headers: { ...h, Origin: cfg.portalUrl } });
  assert.equal(out.status, 302);
  assert.deepEqual(calls.revoke, ['rt-a'], 'sign-out revokes the offline token');
  signedIn('b', 10, 'rt-b');
  signedIn('c', 10, 'rt-c');
  assert.deepEqual(db.deleteSessionsOf({ iss: ISS, sub: 'u1' }).sort(), ['rt-b', 'rt-c'], 'removing a member: their tokens, to revoke');
});

test('session check off: no check, no offline token', async () => {
  const { calls, signedIn, signedInAs } = setup({ OIDC_SESSION_CHECK: 'false' });
  assert.ok(await signedInAs(signedIn('a', 4000, '')));
  assert.equal(calls.check.length, 0);
});
