/** @jsxImportSource hono/jsx */
// The portal's routes: the login, the authorization endpoint for Caddy (/auth), the overview of the services,
// membership (requests and invitations), and the admin page.
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { csrf } from 'hono/csrf';
import { secureHeaders } from 'hono/secure-headers';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { Db, Id, SessionRow } from './db.js';
import { ICON, ICON_MAX_BYTES, type SessionLimits, type Settings } from './settings.js';
import type { LoginResult, Oidc } from './oidc.js';
import type { Mail } from './mail.js';
import { decide, isLabMember, safeReturnUrl, sessionValid, stepUpValid, type Membership, type Person } from './authz.js';
import * as V from './views.js';
import { MAX_INVITEES, parseInviteeList } from './batch.js';
import { isFirstAdmin } from './admins.js';

const SESSION_COOKIE = 'lab_session';
const LOGIN_COOKIE = 'lab_login';
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** After a rejected request, the next one can be made after this long */
const REQUEST_AGAIN_AFTER = 7 * 24 * 3600;

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const idOf = (s: Id): Id => ({ iss: s.iss, sub: s.sub });

/** The issuer of sign-ins in development mode (no OIDC provider) */
export const DEV_ISSUER = 'dev';

/** oidc is missing in development mode; issuer is the provider's (or DEV_ISSUER) */
export type Deps = { cfg: Config; db: Db; settings: Settings; oidc?: Oidc; issuer: string; mail: Mail };

export function createApp({ cfg, db, settings, oidc, issuer, mail }: Deps) {
  const app = new Hono();
  const membership: Membership = {
    isAdmin: (p) => p.iss === issuer && db.isAdmin(p),
    isMember: (p) => db.isMember(p),
  };
  const rules = { insecureDisable2fa: cfg.insecureDisable2fa };
  const portal = (path: string) => `${cfg.portalUrl}${path}`;
  // Development mode runs on http://localhost: cookies without Secure and without a domain
  const secure = !cfg.devMode;
  const cookieDomain = cfg.devMode ? undefined : cfg.labDomain;
  /** Where to return after a login: only addresses in the lab zone (in development mode: on the portal itself) */
  const returnUrl = (raw: string | undefined) =>
    cfg.devMode ? (raw?.startsWith(`${cfg.portalUrl}/`) ? raw : portal('/')) : safeReturnUrl(raw, cfg.labDomain);

  const defaults = { idle: cfg.sessionIdle, max: cfg.sessionMax };
  /** Session checks in progress, per session: concurrent requests wait for the same check */
  const checks = new Map<string, Promise<boolean>>();
  /** The session check (OIDC_SESSION_CHECK): at most every OIDC_SESSION_CHECK_INTERVAL, ask the provider whether the
   *  session still exists (refresh the offline token). False: the provider ended it. */
  function stillValidAtProvider(row: SessionRow): Promise<boolean> {
    if (!oidc || !row.refresh_token || now() - row.checked_at < cfg.sessionCheckInterval) return Promise.resolve(true);
    let check = checks.get(row.id);
    if (!check) {
      check = oidc
        .check(row.refresh_token)
        .then((result) => {
          if (result.status === 'ended') return false;
          if (result.status === 'unreachable') console.warn(`Session check: the provider can't be reached, the session stays (${result.reason})`);
          db.checkedSession(row.id, result.status === 'valid' ? result.refreshToken : row.refresh_token);
          // The current email address, verification and name (e.g. after a change in the account settings)
          const who = result.status === 'valid' ? result.identity : undefined;
          if (who && who.sub === row.sub && who.email) {
            const id = { iss: row.iss, sub: row.sub };
            db.updateUser(id, who.email, who.emailVerified, who.name);
            joinByInvitations(id, who.email, who.emailVerified);
          }
          return true;
        })
        .finally(() => checks.delete(row.id));
      checks.set(row.id, check);
    }
    return check;
  }

  /** Ends sessions at the provider too (their offline tokens), without waiting */
  const revoke = (tokens: string[]) => {
    for (const token of tokens) if (token) void oidc?.revoke(token);
  };

  /** The signed-in person, or null. The portal keeps its own sessions: they end after AUTH_SESSION_IDLE without
   *  use, after AUTH_SESSION_MAX, or on sign-out here. An app may have its own limits (services.yml): then the
   *  session counts for that app under those limits. With the session check, they also end when the provider
   *  ends the session (signed out in the account console, user disabled). */
  async function session(c: Context, limits: SessionLimits = defaults): Promise<SessionRow | null> {
    const token = getCookie(c, SESSION_COOKIE);
    if (!token) return null;
    const id = hash(token);
    const row = db.getSession(id);
    if (!row) return null;
    const t = now();
    if (!sessionValid(row, t, settings.longestSession(defaults))) {
      db.deleteSession(id); // expired for every app
      revoke([row.refresh_token]);
      return null;
    }
    if (!sessionValid(row, t, limits)) return null; // expired for this app (sign in again)
    if (!(await stillValidAtProvider(row))) {
      db.deleteSession(id); // ended at the provider
      return null;
    }
    if (t - row.last_seen > 60) db.touchSession(id);
    // As it is now: a session check may have updated the email address
    return db.getSession(id) ?? null;
  }

  const person = (s: SessionRow): Person => ({ iss: s.iss, sub: s.sub, hasMfa: !!s.has_mfa });
  const isAdmin = (s: SessionRow) => membership.isAdmin(person(s));
  const isMember = (s: SessionRow) => isLabMember(person(s), membership);
  /** Requests and invitations need an address the provider verified (otherwise anyone could claim one) */
  const verified = (s: { email_verified: number }) => !!s.email_verified || cfg.insecureDisableEmailVerification;
  /** How an admin appears in the log and in emails: their name, or else their email address */
  const adminName = (s: SessionRow) => db.getUser(idOf(s))?.name || s.email;
  const ctx = (s?: SessionRow | null): V.Ctx => ({
    labName: cfg.labName,
    accountUrl: cfg.accountLink,
    registrationOpen: cfg.registrationOpen,
    email: s?.email,
    name: s ? (db.getUser(idOf(s))?.name ?? undefined) : undefined,
    isAdmin: s ? isAdmin(s) : false,
  });
  /** Admin changes: a 2FA login of at most AUTH_STEP_UP_MAX_AGE ago, and at most AUTH_STEP_UP_IDLE since the
   *  login or the last admin change (each change renews it). */
  const recentStepUp = (s: SessionRow) =>
    stepUpValid(s, now(), { idle: cfg.stepUpIdle, max: cfg.stepUpMaxAge }, cfg.insecureDisable2fa);
  const loginUrl = (rd: string, stepUp = false) => portal(`/login?rd=${encodeURIComponent(rd)}${stepUp ? '&step_up=1' : ''}`);

  /** At sign-in and at a session check (a changed address): invitations to the verified address (as member, as
   *  admin), and ADMIN_EMAIL while there are no admins */
  function joinByInvitations(id: Id, email: string, emailVerified: boolean) {
    joinByInvitation(id, email, emailVerified);
    const ok = emailVerified || cfg.insecureDisableEmailVerification;
    const adminInvitation = ok ? db.getAdminInvitation(email) : undefined;
    const by = adminInvitation?.added_by ?? (isFirstAdmin(db, cfg.adminEmail, email, ok) ? 'ADMIN_EMAIL' : undefined);
    if (by && !db.isAdmin(id)) {
      db.transaction(() => {
        db.addAdmin(id, by);
        db.removeAdminInvitation(email);
        db.log(by, by === 'ADMIN_EMAIL' ? 'made first admin' : 'invited as admin, joined', email);
      });
      void mail.adminChanged(allAdminEmails(), `${email} is now an admin of the ${cfg.labName} (added by ${by}).`);
    } else if (adminInvitation) db.removeAdminInvitation(email);
    // Admins are members too (an admin from admins.yml who signs in for the first time)
    if (db.isAdmin(id) && !db.isMember(id)) db.addMember(id, 'admin');
  }
  /** All admins' addresses (for changes to the admins: everyone hears of them, also those without request emails) */
  const allAdminEmails = () => db.admins().flatMap((a) => (a.email ? [a.email] : []));

  /** At sign-in: someone invited by email becomes a member when the provider verified that address. */
  function joinByInvitation(id: Id, email: string, emailVerified: boolean) {
    if (!emailVerified && !cfg.insecureDisableEmailVerification) return;
    const invitation = db.getInvitation(email);
    if (!invitation) return;
    db.transaction(() => {
      if (!db.isMember(id)) {
        db.addMember(id, invitation.added_by);
        db.setUserName(id, invitation.name);
        db.settleRequestsOf(id, invitation.added_by);
        db.log(invitation.added_by, 'invited, joined', email);
      }
      db.removeInvitation(email);
    });
  }

  app.use('*', async (_c, next) => {
    settings.refresh();
    await next();
  });
  app.use('/static/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'public, max-age=3600');
  });
  // Pages: no framing, no inline scripts, same-origin forms only
  for (const path of ['/', '/login', '/callback', '/logout', '/signed-out', '/access', '/mfa', '/request', '/profile', '/unavailable', '/admin', '/admin/*'])
    app.use(path, secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'self'"], formAction: cfg.oidcHost ? ["'self'", new URL(cfg.oidcHost).origin] : ["'self'"], frameAncestors: ["'none'"] } }));
  for (const path of ['/login', '/logout', '/request', '/profile', '/admin/*']) app.use(path, csrf({ origin: cfg.portalUrl }));

  app.get('/health', (c) => c.text('ok'));

  // ---- Authorization endpoint for Caddy (forward_auth): only reachable from Caddy, not through the portal's site
  app.get('/auth', async (c) => {
    const host = (c.req.header('X-Forwarded-Host') ?? '').toLowerCase();
    const uri = c.req.header('X-Forwarded-Uri') ?? '/';
    const service = settings.serviceForHost(host);
    if (!service) return c.text('Unknown service', 403);
    const original = `https://${host}${uri.startsWith('/') ? uri : '/'}`;
    const s = await session(c, { idle: service.sessionIdle ?? cfg.sessionIdle, max: service.sessionMax ?? cfg.sessionMax });
    const decision = decide(service, s ? person(s) : null, membership, rules);
    switch (decision.result) {
      case 'allow':
        if (s) {
          c.header('X-Auth-Request-User', s.sub);
          c.header('X-Auth-Request-Email', s.email);
        }
        return c.body(null, 200);
      case 'login':
        return c.redirect(loginUrl(original), 302);
      case 'mfa':
        return c.redirect(portal(`/mfa?rd=${encodeURIComponent(original)}`), 302);
      default:
        return c.redirect(portal(`/access?service=${encodeURIComponent(service.id)}`), 302);
    }
  });

  // ---- Login
  app.get('/login', async (c) => {
    const rd = returnUrl(c.req.query('rd') ?? portal('/'));
    const stepUp = c.req.query('step_up') === '1';
    if (!oidc) return c.html(<V.DevLogin ctx={ctx()} rd={rd} stepUp={stepUp} />);
    const start = await oidc.start(stepUp ? 0 : undefined);
    db.insertLogin({ state: start.state, nonce: start.nonce, verifier: start.verifier, rd, step_up: stepUp ? 1 : 0, created_at: now() });
    setCookie(c, LOGIN_COOKIE, start.state, { path: '/callback', httpOnly: true, secure, sameSite: 'Lax', maxAge: 900 });
    return c.redirect(start.url, 302);
  });

  app.get('/callback', async (c) => {
    // Without a sign-in: "Back to Lab portal" from the provider's account page (see accountLink)
    if (!c.req.query('state') && !c.req.query('code') && !c.req.query('error')) return c.redirect('/', 302);
    const state = c.req.query('state') ?? '';
    const cookieState = getCookie(c, LOGIN_COOKIE);
    deleteCookie(c, LOGIN_COOKIE, { path: '/callback', secure });
    const login = state && cookieState === state ? db.takeLogin(state) : undefined;
    if (!login) return c.html(<V.Message ctx={ctx()} title="Sign-in expired"><p><a href="/login">Sign in again</a>.</p></V.Message>, 400);
    if (c.req.query('error')) {
      return c.html(<V.Message ctx={ctx()} title="Sign-in cancelled"><p><a href="/login">Sign in again</a>.</p></V.Message>, 400);
    }
    if (!oidc) return c.redirect('/', 302);
    let result;
    try {
      const url = new URL(c.req.url);
      result = await oidc.finish(`/callback${url.search}`, login);
    } catch (error) {
      console.error(`Login failed: ${(error as Error).message}`);
      return c.html(<V.Message ctx={ctx()} title="Sign-in failed"><p>Please <a href="/login">try again</a>.</p></V.Message>, 400);
    }
    warnIfProviderShorter(result.refreshExpiresIn);
    return signIn(c, result, login.rd, !!login.step_up);
  });

  // Development mode: sign in as anyone, without a provider (the form of GET /login)
  app.post('/login', async (c) => {
    if (oidc) return c.notFound();
    const body = await c.req.parseBody();
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return c.redirect('/login', 302);
    const t = now();
    const mfa = body.mfa === 'on';
    return signIn(
      c,
      { iss: DEV_ISSUER, sub: email, email, emailVerified: true, name: '', hasMfa: mfa, authAt: t, idToken: '', refreshToken: '' },
      returnUrl(String(body.rd ?? '')),
      body.step_up === '1',
    );
  });

  /** The provider's offline session must last as long as the portal's longest session (the client's offline session
   *  settings in Keycloak), or sessions of apps with longer limits end early: a warning, once */
  let warnedShorter = false;
  function warnIfProviderShorter(refreshExpiresIn: number) {
    const longest = settings.longestSession(defaults);
    if (warnedShorter || !cfg.sessionCheck || !refreshExpiresIn || refreshExpiresIn >= Math.min(longest.idle, longest.max)) return;
    warnedShorter = true;
    console.warn(
      `WARNING: the provider keeps a session ${refreshExpiresIn} s without use, the portal up to ${longest.idle} s: ` +
        `sessions end early. Set the client's offline session idle and max in Keycloak to at least the longest in services.yml.`,
    );
  }

  /** A new session after a login (with the provider, or in development mode) */
  function signIn(
    c: Context,
    result: Omit<LoginResult, 'refreshExpiresIn'>,
    rd: string,
    stepUp: boolean,
  ) {
    const id = { iss: result.iss, sub: result.sub };
    db.upsertUser(id, result.email, result.emailVerified, result.name);
    joinByInvitations(id, result.email, result.emailVerified);
    // A new session (a new cookie value) at every login
    const old = getCookie(c, SESSION_COOKIE);
    const oldRow = old ? db.getSession(hash(old)) : undefined;
    if (oldRow) {
      db.deleteSession(oldRow.id);
      revoke([oldRow.refresh_token]);
    }
    const token = randomBytes(32).toString('base64url');
    const t = now();
    db.insertSession({
      id: hash(token), ...id, email: result.email, email_verified: result.emailVerified ? 1 : 0,
      has_mfa: result.hasMfa ? 1 : 0, auth_at: result.authAt, step_up_at: t, id_token: result.idToken,
      refresh_token: result.refreshToken, checked_at: t, created_at: t, last_seen: t,
    });
    setCookie(c, SESSION_COOKIE, token, { domain: cookieDomain, path: '/', httpOnly: true, secure, sameSite: 'Lax', maxAge: settings.longestSession(defaults).max });
    if (stepUp && !result.hasMfa && !cfg.insecureDisable2fa) return c.redirect(portal(`/mfa?rd=${encodeURIComponent(rd)}&retried=1`), 302);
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
    return c.redirect(oidc.endSessionUrl(row.id_token, portal('/signed-out')), 302);
  });

  // A service that isn't running (Caddy sends browsers here when it can't connect to it)
  app.get('/unavailable', async (c) => {
    const service = settings.services.find((sv) => sv.id === c.req.query('service'));
    const s = await session(c);
    return c.html(
      <V.Unavailable ctx={ctx(s)} serviceName={service?.name ?? 'This service'} url={service ? `https://${service.host}/` : undefined} />,
      503,
    );
  });

  app.get('/signed-out', (c) =>
    c.html(<V.Message ctx={ctx()} title="Signed out"><p>You're signed out of all lab services. <a href="/login">Sign in again</a>.</p></V.Message>),
  );

  // ---- The overview
  /** Links to sites elsewhere that are also shown to people who aren't (yet) members */
  const forEveryone = () => settings.links.filter((l) => l.show === 'everyone');

  // Icons for the cards, from config/icons/ (files the admins put there: served as images, never run)
  app.get('/icons/:file', (c) => {
    const file = c.req.param('file');
    if (!ICON.test(file)) return c.notFound();
    const path = join(settings.iconsDir, file);
    let data: Buffer;
    try {
      if (statSync(path).size > ICON_MAX_BYTES) return c.notFound();
      data = readFileSync(path);
    } catch {
      return c.notFound();
    }
    const ext = file.slice(file.lastIndexOf('.') + 1);
    const type = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext]!;
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      // An SVG opened on its own can't run scripts on the portal's address
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });

  const notMember = (s: SessionRow, serviceName?: string) => {
    const last = db.lastRequestOf(idOf(s));
    const user = db.getUser(idOf(s));
    return (
      <V.NotMember
        ctx={ctx(s)}
        verified={verified(s)}
        pending={last?.status === 'pending' ? last : undefined}
        rejected={last?.status === 'rejected' && now() - (last.decided_at ?? 0) < REQUEST_AGAIN_AFTER ? last : undefined}
        serviceName={serviceName}
        name={user?.name ?? ''}
        institution={user?.institution ?? ''}
        department={user?.department ?? ''}
        links={forEveryone()}
      />
    );
  };

  app.get('/', async (c) => {
    const s = await session(c);
    if (!s) return c.html(<V.Welcome ctx={ctx()} links={forEveryone()} />);
    if (!isMember(s)) return c.html(notMember(s));
    const admin = isAdmin(s);
    const visible = settings.services.filter((sv) => sv.show && (sv.access !== 'admins' || admin));
    return c.html(
      <V.Home ctx={ctx(s)} services={visible} links={settings.links} hasMfa={!!s.has_mfa} confirmMfaUrl={loginUrl(portal('/'), true)} />,
    );
  });

  // Why a service refused: not a member (request membership), or admins only
  app.get('/access', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(portal('/')), 302);
    const name = settings.services.find((sv) => sv.id === c.req.query('service'))?.name ?? 'This service';
    if (!isMember(s)) return c.html(notMember(s, name), 403);
    return c.html(<V.Message ctx={ctx(s)} title="No access"><p>{name} is only for lab admins.</p></V.Message>, 403);
  });

  app.get('/mfa', async (c) => {
    const s = await session(c);
    const rd = returnUrl(c.req.query('rd'));
    const service = settings.serviceForHost(new URL(rd).hostname);
    // No service: confirming a newly added second factor from the overview (the portal itself)
    return c.html(<V.NeedsMfa ctx={ctx(s)} serviceName={service?.name} retryUrl={loginUrl(rd, true)} afterRetry={c.req.query('retried') === '1'} />);
  });

  // ---- Membership requests
  app.post('/request', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(portal('/')), 302);
    const id = idOf(s);
    const last = db.lastRequestOf(id);
    const blocked =
      !verified(s) ||
      isMember(s) ||
      last?.status === 'pending' ||
      (last?.status === 'rejected' && now() - (last.decided_at ?? 0) < REQUEST_AGAIN_AFTER);
    if (blocked) return c.redirect('/', 302);
    const body = await c.req.parseBody();
    const name = String(body.name ?? '').trim().slice(0, 200);
    const message = String(body.message ?? '').trim().slice(0, 2000);
    if (!name) return c.redirect('/', 302);
    db.transaction(() => {
      db.setUserName(id, name, true);
      db.setProfile(id, { institution: profileField(body.institution), department: profileField(body.department) });
      db.addRequest(id, name, message);
      db.log(s.email, 'requested membership', s.email);
    });
    await mail.requestReceived();
    return c.redirect('/', 302);
  });

  // ---- Admin
  async function admin(c: Context): Promise<SessionRow | Response> {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(portal('/admin'), true), 302);
    if (!isAdmin(s)) return c.html(<V.Message ctx={ctx(s)} title="No access"><p>The admin page is only for lab admins.</p></V.Message>, 403);
    return s;
  }
  /** An admin change: needs a recent login with a second factor (else: sign in again, then back to the tab) */
  async function adminChange(c: Context, back: string): Promise<SessionRow | Response> {
    const s = await admin(c);
    if (s instanceof Response) return s;
    if (!recentStepUp(s)) return c.redirect(loginUrl(portal(back), true), 302);
    db.touchStepUp(s.id);
    return s;
  }
  /** After a change: back to its tab, with a note */
  const done = (c: Context, tab: string, note?: V.AdminNote, email = '') =>
    c.redirect(`${tab}${note ? `?note=${note}${email ? `&email=${encodeURIComponent(email)}` : ''}` : ''}`, 302);

  /** The summary of a batch invitation, from the redirect after it */
  const batchResult = (c: Context): V.BatchResult | undefined => {
    if (c.req.query('note') !== 'batch') return undefined;
    const [invited, added, already, invalid] = (c.req.query('counts') ?? '').split(',').map((n) => Number(n) || 0);
    const lines = (c.req.query('invalid') ?? '').split('\n').filter(Boolean);
    return { invited, added, already, invalid, invalidLines: lines };
  };

  /** What every admin tab shows */
  const frame = (c: Context, s: SessionRow, tab: V.AdminTab, back: string): V.AdminFrame => {
    const note = c.req.query('note') as V.AdminNote;
    return {
      ctx: ctx(s),
      tab,
      pendingRequests: db.pendingRequests().length,
      mailEnabled: mail.enabled,
      recent: recentStepUp(s),
      stepUpUrl: loginUrl(portal(back), true),
      note: V.ADMIN_NOTES.includes(note) ? note : undefined,
      noteEmail: c.req.query('email'),
      batch: batchResult(c),
    };
  };
  const pageOf = (c: Context) => Number(c.req.query('page')) || 1;

  app.get('/admin', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminRequests frame={frame(c, s, 'requests', '/admin')} requests={db.pendingRequests()} />);
  });
  app.get('/admin/invite', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminInvite frame={frame(c, s, 'invite', '/admin/invite')} invitations={db.invitations()} />);
  });
  app.get('/admin/members', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    const q = (c.req.query('q') ?? '').trim().slice(0, 200);
    return c.html(
      <V.AdminMembers frame={frame(c, s, 'members', '/admin/members')} members={db.members(q, pageOf(c))} q={q} isAdmin={(m) => db.isAdmin(m)} />,
    );
  });
  app.get('/admin/admins', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminAdmins frame={frame(c, s, 'admins', '/admin/admins')} admins={db.admins()} invitations={db.adminInvitations()} />);
  });
  app.get('/admin/log', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminLog frame={frame(c, s, 'log', '/admin/log')} log={db.logPage(pageOf(c))} />);
  });

  app.post('/admin/requests/:id/:decision', async (c) => {
    const s = await adminChange(c, '/admin');
    if (s instanceof Response) return s;
    const request = db.getRequest(Number(c.req.param('id')));
    const decision = c.req.param('decision');
    if (!request || request.status !== 'pending' || !['approve', 'reject'].includes(decision)) return done(c, '/admin');
    const by = adminName(s);
    if (decision === 'approve') {
      db.transaction(() => {
        db.addMember(idOf(request), by);
        db.decideRequest(request.id, 'approved', by);
        db.log(by, 'approved', request.email);
      });
      await mail.welcome(request.email, request.name);
    } else {
      db.decideRequest(request.id, 'rejected', by);
      db.log(by, 'rejected', request.email);
    }
    return done(c, '/admin');
  });

  /** Invites one person by email address: someone who already signed in with that verified address becomes a
   *  member now; otherwise the invitation waits for their first sign-in. Emails only when sendEmail. */
  async function invite(email: string, name: string, by: string, sendEmail: boolean): Promise<'invited' | 'added' | 'already-member'> {
    if (db.memberByEmail(email)) return 'already-member';
    const user = db.userByVerifiedEmail(email);
    if (user) {
      db.transaction(() => {
        db.addMember(idOf(user), by);
        db.setUserName(idOf(user), name);
        db.settleRequestsOf(idOf(user), by);
        db.log(by, 'added', email);
      });
      if (sendEmail) await mail.welcome(email, name);
      return 'added';
    }
    db.addInvitation(email, name, by);
    db.log(by, 'invited', email);
    if (sendEmail) await mail.invitation(email, name);
    return 'invited';
  }

  app.post('/admin/invitations', async (c) => {
    const s = await adminChange(c, '/admin/invite');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const email = String(body.email ?? '').trim().toLowerCase();
    const name = String(body.name ?? '').trim().slice(0, 200);
    if (!EMAIL.test(email) || !name) return done(c, '/admin/invite', 'invalid');
    return done(c, '/admin/invite', await invite(email, name, adminName(s), true), email);
  });

  // Many at once: a pasted list, one per line ("email" or "email, name"); emails to them only when asked
  app.post('/admin/invitations/batch', async (c) => {
    const s = await adminChange(c, '/admin/invite');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const { invitees, invalid } = parseInviteeList(String(body.list ?? ''));
    if (invitees.length > MAX_INVITEES) return done(c, '/admin/invite', 'invalid');
    const sendEmail = body.send_email === 'on';
    const by = adminName(s);
    const counts = { invited: 0, added: 0, 'already-member': 0 };
    for (const p of invitees) counts[await invite(p.email, p.name, by, sendEmail)]++;
    const q = new URLSearchParams({
      note: 'batch',
      counts: [counts.invited, counts.added, counts['already-member'], invalid.length].join(','),
      invalid: invalid.slice(0, 10).join('\n'),
    });
    return c.redirect(`/admin/invite?${q}`, 302);
  });

  app.post('/admin/invitations/remove', async (c) => {
    const s = await adminChange(c, '/admin/invite');
    if (s instanceof Response) return s;
    const email = String((await c.req.parseBody()).email ?? '').trim().toLowerCase();
    if (db.removeInvitation(email)) db.log(adminName(s), 'withdrew invitation', email);
    return done(c, '/admin/invite');
  });

  app.post('/admin/members/remove', async (c) => {
    const s = await adminChange(c, '/admin/members');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const user = db.getUser(id);
    if (user && db.isAdmin(id)) return done(c, '/admin/members', 'is-admin', user.email);
    if (user && db.removeMember(id)) {
      revoke(db.deleteSessionsOf(id)); // takes effect immediately
      db.log(adminName(s), 'removed', user.email);
    }
    return done(c, '/admin/members');
  });

  // ---- The admins: by email address (at once, or an invitation until their first sign-in); every change is
  //      emailed to all admins, so a taken-over account can't quietly add one
  app.post('/admin/admins/invite', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const email = String((await c.req.parseBody()).email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return done(c, '/admin/admins');
    const by = adminName(s);
    const user = db.userByVerifiedEmail(email);
    if (user && db.isAdmin(idOf(user))) return done(c, '/admin/admins', 'already-admin', email);
    if (user) {
      db.transaction(() => {
        db.addAdmin(idOf(user), by);
        db.settleRequestsOf(idOf(user), by);
        db.log(by, 'made admin', email);
      });
      await mail.adminChanged(allAdminEmails(), `${by} made ${email} an admin of the ${cfg.labName}.`);
      return done(c, '/admin/admins', 'admin-added', email);
    }
    db.addAdminInvitation(email, by);
    db.log(by, 'invited as admin', email);
    await mail.adminInvitation(email);
    await mail.adminChanged(allAdminEmails(), `${by} invited ${email} as an admin of the ${cfg.labName} (an admin from their first sign-in).`);
    return done(c, '/admin/admins', 'admin-invited', email);
  });

  app.post('/admin/admins/invitations/remove', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const email = String((await c.req.parseBody()).email ?? '').trim().toLowerCase();
    if (db.removeAdminInvitation(email)) db.log(adminName(s), 'withdrew admin invitation', email);
    return done(c, '/admin/admins');
  });

  app.post('/admin/admins/remove', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const admins = db.admins();
    const target = admins.find((a) => a.iss === id.iss && a.sub === id.sub);
    if (!target) return done(c, '/admin/admins');
    if (admins.length === 1) return done(c, '/admin/admins', 'last-admin');
    if (target.notify && admins.filter((a) => a.notify).length === 1) return done(c, '/admin/admins', 'last-notify');
    const who = target.email ?? target.name ?? target.sub;
    const before = allAdminEmails();
    db.transaction(() => {
      db.removeAdmin(id);
      db.log(adminName(s), 'removed as admin', who);
    });
    await mail.adminChanged(before, `${adminName(s)} removed ${who} as an admin of the ${cfg.labName} (they stay a member).`);
    return done(c, '/admin/admins');
  });

  app.post('/admin/admins/notify', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const on = body.notify === '1';
    const admins = db.admins();
    const target = admins.find((a) => a.iss === id.iss && a.sub === id.sub);
    if (!target) return done(c, '/admin/admins');
    if (!on && target.notify && admins.filter((a) => a.notify).length === 1) return done(c, '/admin/admins', 'last-notify');
    db.setAdminNotify(id, on);
    db.log(adminName(s), on ? 'request emails on for' : 'request emails off for', target.email ?? target.sub);
    return done(c, '/admin/admins');
  });

  // ---- The user's own profile: institution and department (optional, for the admins)
  const profileField = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);
  app.get('/profile', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(portal('/profile')), 302);
    const user = db.getUser(idOf(s));
    if (!user) return c.redirect('/', 302);
    return c.html(<V.ProfilePage ctx={ctx(s)} user={user} saved={c.req.query('saved') === '1'} />);
  });
  app.post('/profile', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(portal('/profile')), 302);
    const body = await c.req.parseBody();
    db.setProfile(idOf(s), { institution: profileField(body.institution), department: profileField(body.department) });
    return c.redirect('/profile?saved=1', 302);
  });

  app.notFound((c) => c.html(<V.Message ctx={ctx()} title="Not found"><p><a href="/">To the lab services</a>.</p></V.Message>, 404));
  return app;
}
