// The settings from the environment (config.ts): what is refused, and the defaults
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configWith } from './helpers.ts';

const ISS = 'https://id.example.org/realms/idp';
const OIDC = { OIDC_HOST: ISS, OIDC_CLIENT_ID: 'lab-portal', OIDC_CLIENT_SECRET: 's', OIDC_ACCOUNT_URL: `${ISS}/account`, LAB_DOMAIN: 'lab.example.org' };

test('development mode: only when listening on localhost', () => {
  assert.throws(() => configWith({ AUTH_DEV_MODE: 'true', PORTAL_LISTEN_HOST: '0.0.0.0' }), /only allowed when the portal listens on localhost/);
  assert.throws(() => configWith({ AUTH_DEV_MODE: 'true', PORTAL_LISTEN_HOST: '192.168.1.10' }), /localhost/);
  const cfg = configWith({ AUTH_DEV_MODE: 'true' });
  assert.equal(cfg.listenHost, '127.0.0.1', 'localhost by default');
  assert.equal(cfg.portalUrl, 'http://localhost:3000');
  assert.equal(configWith({ AUTH_DEV_MODE: 'true', PORTAL_LISTEN_HOST: '::1' }).listenHost, '::1');
  assert.throws(() => configWith({}), /Missing setting/, 'without development mode the provider is required');
});

test('session check: settings', () => {
  assert.equal(configWith(OIDC).sessionCheck, true, 'on by default');
  assert.equal(configWith(OIDC).sessionCheckInterval, 300);
  assert.equal(configWith({ ...OIDC, OIDC_SESSION_CHECK: 'false' }).sessionCheck, false);
  assert.throws(() => configWith({ ...OIDC, OIDC_SESSION_CHECK: 'maybe' }), /true or false/);
  assert.equal(configWith({ AUTH_DEV_MODE: 'true', OIDC_SESSION_CHECK: 'true' }).sessionCheck, false, 'never in development mode');
});

test('the account page: required while a second factor can be required', () => {
  const { OIDC_ACCOUNT_URL, ...withoutAccount } = OIDC;
  assert.throws(() => configWith(withoutAccount), /OIDC_ACCOUNT_URL/);
  assert.equal(configWith(OIDC).accountUrl, OIDC_ACCOUNT_URL);
  assert.equal(configWith({ ...withoutAccount, AUTH_INSECURE_DISABLE_2FA: 'true' }).accountUrl, '', 'without 2FA: optional');
});

test('the account page link has a way back to the portal (Keycloak: referrer, to a registered redirect URI)', () => {
  const cfg = configWith(OIDC);
  const u = new URL(cfg.accountLink);
  assert.equal(`${u.origin}${u.pathname}`, `${ISS}/account`);
  assert.equal(u.searchParams.get('referrer'), 'lab-portal');
  assert.equal(u.searchParams.get('referrer_uri'), 'https://lab.example.org/callback');
  assert.equal(cfg.accountUrl, `${ISS}/account`, 'the plain address stays for emails');
});
