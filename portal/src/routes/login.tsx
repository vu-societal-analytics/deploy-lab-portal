/** @jsxImportSource hono/jsx */
// Signing in and out, with the provider or (in development mode) as anyone.
//
// Signing in takes two steps when the session check is on. The first is an ordinary login. The second asks for the
// offline token of the session check, without showing a page. Asking for it in the first step would be simpler, but
// Keycloak then keeps no sign-in session for the browser, and every other app would ask for the password again.
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { randomBytes } from 'node:crypto';
import { hash } from '../apikeys.js';
import { EMAIL, SESSION_COOKIE, now, type Portal } from '../context.js';
import type { LoginRow } from '../db.js';
import type { LoginResult } from '../oidc.js';
import { DevLogin } from '../views/account.js';
import { Message } from '../views/layout.js';

/** One cookie per login in progress, so signing in in two tabs at once works */
const loginCookie = (state: string) => `lab_login_${state.slice(0, 16)}`;

type SignIn = Omit<LoginResult, 'refreshExpiresIn'>;

export function loginRoutes(portal: Portal) {
  const { cfg, db, settings, oidc, issuer, defaults, url, returnUrl, session, view, joinByInvitations } = portal;
  const app = new Hono();
  // Development mode runs on http://localhost: cookies without Secure and without a domain
  const secure = !cfg.devMode;
  const cookieDomain = cfg.devMode ? undefined : cfg.labDomain;

  /** Sends the browser to the provider */
  async function toProvider(c: Context, options: Parameters<NonNullable<typeof oidc>['start']>[0], row: Pick<LoginRow, 'rd' | 'stage'> & Partial<LoginRow>) {
    const start = await oidc!.start(options);
    db.insertLogin({ state: start.state, nonce: start.nonce, verifier: start.verifier, step_up: 0, first: '', created_at: now(), ...row });
    setCookie(c, loginCookie(start.state), start.state, { path: '/callback', httpOnly: true, secure, sameSite: 'Lax', maxAge: 900 });
    return c.redirect(start.url, 302);
  }

  app.get('/login', async (c) => {
    const rd = returnUrl(c.req.query('rd') ?? url('/'));
    const stepUp = c.req.query('step_up') === '1';
    if (!oidc) return c.html(<DevLogin ctx={view()} rd={rd} stepUp={stepUp} />);
    return toProvider(c, { fresh: stepUp || c.req.query('recent') === '1' }, { rd, step_up: stepUp ? 1 : 0, stage: 'login' });
  });

  // Setting up a second factor: straight to that page of the provider
  app.get('/two-factor/set-up/:method', async (c) => {
    const back = url('/two-factor');
    if (!(await session(c))) return c.redirect(portal.loginUrl(back), 302);
    const method = c.req.param('method');
    const action = method === 'passkey' || method === 'app' ? cfg.setupActions[method] : undefined;
    if (!oidc || !action) return c.redirect(back, 302);
    return toProvider(c, { action }, { rd: back, stage: 'setup' });
  });

  app.get('/callback', async (c) => {
    const { state = '', code, error, kc_action_status: setUp } = c.req.query();
    // Without a sign-in: "Back to Lab portal" from the provider's account page (see accountLink)
    if (!state && !code && !error) return c.redirect('/', 302);
    const cookieState = getCookie(c, loginCookie(state));
    deleteCookie(c, loginCookie(state), { path: '/callback', secure });
    const login = state && cookieState === state ? db.takeLogin(state) : undefined;
    const failed = (title: string) =>
      c.html(<Message ctx={view()} title={title}><p>Please <a href={`/login${login ? `?rd=${encodeURIComponent(login.rd)}` : ''}`}>sign in again</a>.</p></Message>, 400);
    if (!oidc) return c.redirect('/', 302);
    if (!login) {
      // E.g. the browser's back button after signing in: nothing is wrong then
      if (await session(c)) return c.redirect('/', 302);
      return failed('Sign-in expired');
    }
    if (login.stage === 'setup') return c.redirect(`${login.rd}?set-up=${!error && setUp === 'success' ? 'done' : setUp === 'cancelled' ? 'cancelled' : 'failed'}`, 302);
    // The silent step needs the provider's sign-in session. Without one: once more, with the login page
    if (error && login.stage === 'offline') return toProvider(c, { offline: true, fresh: !!login.step_up }, { rd: login.rd, step_up: login.step_up, stage: 'offline-login' });
    if (error) return failed('Sign-in cancelled');

    const offline = login.stage !== 'login';
    let result: LoginResult;
    try {
      result = await oidc.finish(`/callback${new URL(c.req.url).search}`, login, offline);
    } catch (e) {
      console.error(`Login failed: ${(e as Error).message}`);
      return failed('Sign-in failed');
    }
    if (login.stage === 'login' && cfg.sessionCheck) {
      const { sub, hasMfa, authAt } = result;
      return toProvider(c, { offline: true, silent: true }, { rd: login.rd, step_up: login.step_up, stage: 'offline', first: JSON.stringify({ sub, hasMfa, authAt }) });
    }
    if (login.stage === 'offline') {
      // The first step was the login: when it was, and whether it had a second factor
      const { sub, ...first } = JSON.parse(login.first) as Pick<LoginResult, 'sub' | 'hasMfa' | 'authAt'>;
      if (sub !== result.sub) return failed('Sign-in failed');
      result = { ...result, ...first };
    }
    if (offline) warnIfProviderShorter(result.refreshExpiresIn);
    return signIn(c, result, login.rd, !!login.step_up);
  });

  // Development mode: sign in as anyone, without a provider (the form of GET /login)
  app.post('/login', async (c) => {
    if (oidc) return c.notFound();
    const body = await c.req.parseBody();
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return c.redirect('/login', 302);
    const dev = { iss: issuer, sub: email, email, emailVerified: true, name: '', hasMfa: body.mfa === 'on', authAt: now(), idToken: '', refreshToken: '' };
    return signIn(c, dev, returnUrl(String(body.rd ?? '')), body.step_up === '1');
  });

  /** The provider's offline session must outlast the portal's longest session (the client's offline session settings in
   *  Keycloak), or sessions end early: a warning, once. It only sees the session checks, so its idle limit needs the
   *  time between two checks on top. */
  let warnedShorter = false;
  function warnIfProviderShorter(refreshExpiresIn: number) {
    const longest = settings.longestSession(defaults);
    const needed = Math.min(longest.idle + cfg.sessionCheckInterval, longest.max);
    if (warnedShorter || !refreshExpiresIn || refreshExpiresIn >= needed) return;
    warnedShorter = true;
    console.warn(
      `WARNING: the provider ends a session after ${refreshExpiresIn} s without a session check, the portal needs ${needed} s: ` +
        `some sessions end early. Raise the client's Client Offline Session Idle and Max in Keycloak (see the README).`,
    );
  }

  /** A new session after a login (with the provider, or in development mode) */
  function signIn(c: Context, result: SignIn, rd: string, stepUp: boolean) {
    const id = { iss: result.iss, sub: result.sub };
    db.upsertUser(id, result.email, result.emailVerified, result.name);
    joinByInvitations(id, result.email, result.emailVerified);
    // A new session (a new cookie value) at every login
    const old = getCookie(c, SESSION_COOKIE);
    if (old) db.deleteSession(hash(old));
    const token = randomBytes(32).toString('base64url');
    const t = now();
    db.insertSession({
      id: hash(token), ...id, email: result.email, email_verified: result.emailVerified ? 1 : 0,
      has_mfa: result.hasMfa ? 1 : 0, auth_at: result.authAt, step_up_at: result.authAt, id_token: result.idToken,
      refresh_token: result.refreshToken, checked_at: t, created_at: t, last_seen: t,
    });
    setCookie(c, SESSION_COOKIE, token, { domain: cookieDomain, path: '/', httpOnly: true, secure, sameSite: 'Lax', maxAge: settings.longestSession(defaults).max });
    if (stepUp && !result.hasMfa && !cfg.insecureDisable2fa) return c.redirect(url(`/mfa?rd=${encodeURIComponent(rd)}&retried=1`), 302);
    return c.redirect(rd, 302);
  }

  app.post('/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const row = token ? db.getSession(hash(token)) : undefined;
    if (token) db.deleteSession(hash(token));
    // The offline session at the provider: a sign-out there (below) doesn't end it
    if (row?.refresh_token) await oidc?.revoke(row.refresh_token);
    deleteCookie(c, SESSION_COOKIE, { domain: cookieDomain, path: '/', secure });
    if (!row || !oidc) return c.redirect('/signed-out', 302);
    return c.redirect(oidc.endSessionUrl(row.id_token, url('/signed-out')), 302);
  });

  app.get('/signed-out', (c) =>
    c.html(<Message ctx={view()} title="Signed out"><p>You're signed out of the lab services. <a href="/login">Sign in again</a>, or go to the <a href="/">overview</a>.</p></Message>),
  );

  return app;
}
