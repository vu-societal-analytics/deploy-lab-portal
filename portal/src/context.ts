// What the routes share: the session of a request, who that is and what they may do, and the way to the login.
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { hash } from './apikeys.js';
import { isFirstAdmin } from './admins.js';
import { kindOf, safeReturnUrl, sessionValid, stepUpValid, type MemberType, type Membership, type Person } from './authz.js';
import type { Config } from './config.js';
import type { Db, Id, SessionRow } from './db.js';
import type { Mail } from './mail.js';
import type { Oidc } from './oidc.js';
import type { Service, SessionLimits, Settings } from './settings.js';
import type { Ctx } from './views/layout.js';

export const SESSION_COOKIE = 'lab_session';
export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const now = () => Math.floor(Date.now() / 1000);
export const idOf = (s: Id): Id => ({ iss: s.iss, sub: s.sub });
export const personOf = (s: SessionRow): Person => ({ iss: s.iss, sub: s.sub, hasMfa: !!s.has_mfa });

/** oidc is missing in development mode; issuer is the provider's (or DEV_ISSUER) */
export type Deps = { cfg: Config; db: Db; settings: Settings; oidc?: Oidc; issuer: string; mail: Mail };

/** What a login must be for the page it returns to: any; recent: a new one; mfa: a new one with a second factor */
export type LoginKind = 'any' | 'recent' | 'mfa';

export type Portal = ReturnType<typeof createPortal>;

export function createPortal(deps: Deps) {
  const { cfg, db, settings, oidc, issuer, mail } = deps;
  const membership: Membership = {
    isAdmin: (p) => p.iss === issuer && db.isAdmin(p),
    typeOf: (p) => db.typeOf(p),
  };
  const rules = { insecureDisable2fa: cfg.insecureDisable2fa };
  const defaults: SessionLimits = { idle: cfg.sessionIdle, max: cfg.sessionMax };

  // ---- Addresses
  const url = (path: string) => `${cfg.portalUrl}${path}`;
  /** Where to return after a login: only addresses in the lab zone (in development mode: on the portal itself) */
  const returnUrl = (raw: string | undefined) =>
    cfg.devMode ? (raw?.startsWith(`${cfg.portalUrl}/`) ? raw : url('/')) : safeReturnUrl(raw, cfg.labDomain);
  const loginUrl = (rd: string, kind: LoginKind = 'any') =>
    url(`/login?rd=${encodeURIComponent(rd)}${{ any: '', recent: '&recent=1', mfa: '&step_up=1' }[kind]}`);

  // ---- The session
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
            const id = idOf(row);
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

  /** Ends offline sessions at the provider (see revoke in oidc.ts), without waiting */
  const revoke = (tokens: string[]) => {
    for (const token of tokens) if (token) void oidc?.revoke(token);
  };

  // ---- Who it is
  const isAdmin = (s: SessionRow) => membership.isAdmin(personOf(s));
  const kind = (s: SessionRow): MemberType | null => kindOf(personOf(s), membership);
  /** Requests and invitations need an address the provider verified (otherwise anyone could claim one) */
  const verified = (s: { email_verified: number }) => !!s.email_verified || cfg.insecureDisableEmailVerification;
  /** The name of a service, for a page that anyone can open: services for admins, and services that aren't listed
   *  (show: false), are only named to people who may know of them */
  const serviceName = (service: Service | undefined, s: SessionRow | null) =>
    service && (service.access === 'admins' ? s && isAdmin(s) : service.show || (s && kind(s))) ? service.name : undefined;
  /** How an admin appears in the log and in emails: their name, or else their email address */
  const adminName = (s: SessionRow) => db.getUser(idOf(s))?.name || s.email;
  /** A login of at most AUTH_STEP_UP_MAX_AGE ago, and at most AUTH_STEP_UP_IDLE since the login or the last sensitive
   *  action (each one renews it). Admin changes: with a second factor. Creating an API key: any login. */
  const recentLogin = (s: SessionRow, needsMfa: boolean) =>
    stepUpValid(s, now(), { idle: cfg.stepUpIdle, max: cfg.stepUpMaxAge }, !needsMfa || cfg.insecureDisable2fa);

  /** What every page needs to know */
  const view = (s?: SessionRow | null): Ctx => ({
    labName: cfg.labName,
    accountUrl: cfg.accountLink,
    registrationOpen: cfg.registrationOpen,
    signInHint: cfg.signInHint,
    email: s?.email,
    name: s ? (db.getUser(idOf(s))?.name ?? undefined) : undefined,
    isAdmin: s ? isAdmin(s) : false,
    hasApi: !!s && !!kind(s) && settings.apiServices.length > 0,
  });

  // ---- Joining the lab by an invitation
  /** All admins' addresses (for changes to the admins: everyone hears of them, also those without request emails) */
  const allAdminEmails = () => db.admins().flatMap((a) => (a.email ? [a.email] : []));

  /** At sign-in and at a session check (a changed address): invitations to the verified address (as member, as
   *  admin), and ADMIN_EMAIL while there are no admins */
  function joinByInvitations(id: Id, email: string, emailVerified: boolean) {
    const ok = emailVerified || cfg.insecureDisableEmailVerification;
    if (ok) joinByInvitation(id, email);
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

  function joinByInvitation(id: Id, email: string) {
    const invitation = db.getInvitation(email);
    if (!invitation) return;
    db.transaction(() => {
      // An invitation never takes something away: a lab member invited as a student stays a lab member
      if (db.typeOf(id) !== 'member') {
        const { type, course, ends_at, plan } = invitation;
        db.addMember(id, invitation.added_by, { type, course, ends_at, plan });
        db.setUserName(id, invitation.name);
        db.settleRequestsOf(id, invitation.added_by);
        db.log(invitation.added_by, type === 'student' ? 'invited, joined as student' : 'invited, joined', email);
      }
      db.removeInvitation(email);
    });
  }

  return {
    ...deps, membership, rules, defaults, url, returnUrl, loginUrl, session, revoke,
    isAdmin, kind, verified, serviceName, adminName, recentLogin, view, allAdminEmails, joinByInvitations,
  };
}
