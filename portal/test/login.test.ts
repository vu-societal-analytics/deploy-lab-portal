// Signing in with the provider: the two steps (so the browser keeps its sign-in session at the provider), several tabs
// at once, a step that fails, and setting up a second factor
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configWith } from './helpers.ts';
import { createApp } from '../src/app.tsx';
import { Db } from '../src/db.ts';
import { Mail } from '../src/mail.ts';
import type { LoginResult, Oidc } from '../src/oidc.ts';
import { Settings } from '../src/settings.ts';

const ISS = 'https://id.example.org/realms/idp';
type Options = NonNullable<Parameters<Oidc['start']>[0]>;

/** A browser (one cookie jar) at the portal, with a fake provider that remembers what it was asked */
function setup(vars: Record<string, string> = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'portal-login-')), 'services.yml');
  writeFileSync(file, 'services: {}\n');
  const cfg = configWith({
    OIDC_HOST: ISS, OIDC_CLIENT_ID: 'lab-portal', OIDC_CLIENT_SECRET: 's', OIDC_ACCOUNT_URL: `${ISS}/account`, LAB_DOMAIN: 'lab.example.org', SERVICES_FILE: file, ...vars,
  });
  const db = new Db(':memory:');
  const asked: Options[] = [];
  const revoked: string[] = [];
  const user: Partial<LoginResult> = {};
  const oidc = {
    issuer: ISS,
    start: async (o: Options = {}) => {
      const state = `state-${asked.push(o)}-${'x'.repeat(20)}`;
      return { url: `${ISS}/auth?state=${state}`, state, nonce: 'n', verifier: 'v' };
    },
    finish: async (_path: string, _expected: unknown, offline: boolean) => ({
      iss: ISS, sub: 'u1', email: 'u1@x.org', emailVerified: true, name: 'U', hasMfa: false, authAt: Math.floor(Date.now() / 1000), idToken: 'id',
      refreshToken: offline ? `rt-${asked.length}` : '', refreshExpiresIn: 0, ...user,
    }),
    revoke: async (t: string) => void revoked.push(t),
  } as unknown as Oidc;
  const app = createApp({ cfg, db, settings: new Settings(file, cfg.labDomain), oidc, issuer: ISS, mail: new Mail(cfg, db, () => []) });
  const jar = new Map<string, string>();
  const go = async (path: string) => {
    const res = await app.request(path, { headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)];
      if (value && !/Max-Age=0/i.test(line)) jar.set(name, value);
      else jar.delete(name);
    }
    return { status: res.status, location: res.headers.get('location') ?? '', text: await res.text() };
  };
  const stateOf = (location: string) => new URL(location).searchParams.get('state')!;
  const rowOf = () => (db as any).db.prepare('SELECT * FROM sessions').all() as { refresh_token: string; has_mfa: number }[];
  return { go, stateOf, asked, revoked, user, rowOf, jar };
}

test('signing in: an ordinary login first, then the offline token without a page', async () => {
  const { go, stateOf, asked, user, rowOf } = setup();
  user.hasMfa = true;
  const first = await go(`/login?rd=${encodeURIComponent('https://notes.lab.example.org/x')}`);
  assert.equal(asked[0].offline, undefined, 'asking for it at the login would leave the browser without a sign-in session');
  const second = await go(`/callback?state=${stateOf(first.location)}&code=c`);
  assert.deepEqual([asked[1].offline, asked[1].silent], [true, true]);
  assert.equal(rowOf().length, 0, 'not signed in yet: the session check is missing');
  user.hasMfa = false; // the silent step has no second factor of its own
  const done = await go(`/callback?state=${stateOf(second.location)}&code=c`);
  assert.equal(done.location, 'https://notes.lab.example.org/x');
  assert.deepEqual(rowOf().map((r) => [r.refresh_token, r.has_mfa]), [['rt-2', 1]], 'the second factor of the login counts');
});

test('signing in: when the silent step is not possible, the login page once more', async () => {
  const { go, stateOf, asked, rowOf } = setup();
  const second = await go(`/callback?state=${stateOf((await go('/login')).location)}&code=c`);
  const third = await go(`/callback?state=${stateOf(second.location)}&error=login_required`);
  assert.deepEqual([asked[2].offline, !!asked[2].silent], [true, false]);
  await go(`/callback?state=${stateOf(third.location)}&code=c`);
  assert.equal(rowOf()[0].refresh_token, 'rt-3');
});

test('signing in: the second step as someone else is refused', async () => {
  const { go, stateOf, user, rowOf } = setup();
  const second = await go(`/callback?state=${stateOf((await go('/login')).location)}&code=c`);
  user.sub = 'someone-else';
  assert.equal((await go(`/callback?state=${stateOf(second.location)}&code=c`)).status, 400);
  assert.equal(rowOf().length, 0);
});

test('two tabs that sign in at the same time both work; going back after signing in is no error', async () => {
  const { go, stateOf } = setup({ OIDC_SESSION_CHECK: 'false' });
  const a = await go('/login?rd=https%3A%2F%2Fa.lab.example.org%2F');
  const b = await go('/login?rd=https%3A%2F%2Fb.lab.example.org%2F');
  assert.equal((await go(`/callback?state=${stateOf(a.location)}&code=c`)).location, 'https://a.lab.example.org/');
  assert.equal((await go(`/callback?state=${stateOf(b.location)}&code=c`)).location, 'https://b.lab.example.org/');
  assert.equal((await go(`/callback?state=${stateOf(a.location)}&code=c`)).location, '/', 'used before, but signed in');
  const { go: stranger } = setup({ OIDC_SESSION_CHECK: 'false' });
  assert.equal((await stranger(`/callback?state=${stateOf(a.location)}&code=c`)).status, 400, 'a login of another browser');
});

test('signing in again ends nothing at the provider (that would end the new session too)', async () => {
  const { go, stateOf, revoked, rowOf } = setup();
  for (let i = 0; i < 2; i++) {
    const second = await go(`/callback?state=${stateOf((await go('/login')).location)}&code=c`);
    await go(`/callback?state=${stateOf(second.location)}&code=c`);
  }
  assert.equal(rowOf().length, 1, 'the old session is replaced');
  assert.deepEqual(revoked, []);
});

test('setting up a second factor: straight to that page of Keycloak, and back', async () => {
  const { go, stateOf, asked, jar } = setup({ OIDC_SESSION_CHECK: 'false' });
  assert.match((await go('/two-factor/set-up/app')).location, /\/login\?/, 'signed in first');
  await go(`/callback?state=${stateOf((await go('/login')).location)}&code=c`);
  const html = (await go('/two-factor')).text;
  assert.match(html, /set-up\/passkey/);
  assert.match(html, /Google or GitHub, a second factor that you use there/);
  const passkey = await go('/two-factor/set-up/passkey');
  assert.equal(asked.at(-1)!.action, 'webauthn-register-passwordless');
  const session = jar.get('lab_session');
  assert.match((await go(`/callback?state=${stateOf(passkey.location)}&code=c&kc_action_status=success`)).location, /two-factor\?set-up=done$/);
  assert.equal(jar.get('lab_session'), session, 'the session stays as it is');
  assert.match((await go('/two-factor?set-up=done')).text, /It(&#39;|')s set up/);
  const app = await go('/two-factor/set-up/app');
  assert.equal(asked.at(-1)!.action, 'CONFIGURE_TOTP');
  assert.match((await go(`/callback?state=${stateOf(app.location)}&code=c&kc_action_status=cancelled`)).location, /set-up=cancelled$/);
  assert.equal((await go('/two-factor/set-up/constructor')).location, 'https://lab.example.org/two-factor');
});

test('another provider than Keycloak: no direct links, but the account page', async () => {
  const { go, stateOf } = setup({ OIDC_SESSION_CHECK: 'false', OIDC_HOST: 'https://id.example.org' });
  await go(`/callback?state=${stateOf((await go('/login')).location)}&code=c`);
  const html = (await go('/two-factor')).text;
  assert.doesNotMatch(html, /set-up\//);
  assert.match(html, /Set it up in your/);
});
