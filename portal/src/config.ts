// Settings from the environment (.env). Names follow the lab's Authentication standard where they overlap.

function env(name: string, fallback?: string): string {
  const value = process.env[name]?.trim();
  if (value) return value;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing setting: ${name} (in .env)`);
}

function flag(name: string): boolean {
  return ['true', '1', 'yes'].includes((process.env[name] ?? '').trim().toLowerCase());
}

function bool(name: string, fallback: boolean): boolean {
  const raw = (process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (['true', '1', 'yes'].includes(raw)) return true;
  if (['false', '0', 'no'].includes(raw)) return false;
  throw new Error(`${name} must be true or false`);
}

function seconds(name: string, fallback: number): number {
  const value = Number(env(name, String(fallback)));
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number of seconds`);
  return value;
}

export type MfaClaim = { claim: 'amr' | 'acr'; value: string };

function mfaClaim(): MfaClaim {
  const raw = env('OIDC_MFA_CLAIM', 'amr:mfa');
  const [claim, ...rest] = raw.split(':');
  const value = rest.join(':');
  if ((claim !== 'amr' && claim !== 'acr') || !value) throw new Error('OIDC_MFA_CLAIM must be amr:<value> or acr:<value>');
  return { claim, value };
}

/** Direct links to setting up a second factor, as the names of Keycloak's "application initiated actions". On by
 *  default when the provider looks like Keycloak (/realms/ in its address); "none" turns one off. Without them, the
 *  portal links to the provider's account page. */
export type SetupMethod = 'passkey' | 'app';
function setupActions(issuer: string): Partial<Record<SetupMethod, string>> {
  const keycloak = issuer.includes('/realms/');
  const action = (name: string, fallback: string) => {
    const value = env(name, keycloak ? fallback : 'none');
    return value === 'none' ? undefined : value;
  };
  return {
    passkey: action('OIDC_SETUP_PASSKEY_ACTION', 'webauthn-register-passwordless'),
    app: action('OIDC_SETUP_APP_ACTION', 'CONFIGURE_TOTP'),
  };
}

/** Addresses that only this computer can reach: the only ones allowed in development mode */
const LOCAL = ['127.0.0.1', 'localhost', '::1'];

export function loadConfig() {
  /** Development mode (the lab's Authentication standard): no OIDC provider, sign in as any test user.
   *  Only on this computer: the portal refuses to start unless it listens on localhost. */
  const devMode = flag('AUTH_DEV_MODE');
  const listenHost = env('PORTAL_LISTEN_HOST', devMode ? '127.0.0.1' : '0.0.0.0');
  const listenPort = Number(env('PORTAL_PORT', '3000'));
  if (devMode && !LOCAL.includes(listenHost))
    throw new Error(`AUTH_DEV_MODE is only allowed when the portal listens on localhost (PORTAL_LISTEN_HOST=127.0.0.1), not on ${listenHost}`);
  const labDomain = env('LAB_DOMAIN', devMode ? 'localhost' : undefined).toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!devMode && !flag('AUTH_INSECURE_DISABLE_2FA') && !env('OIDC_ACCOUNT_URL', ''))
    throw new Error(
      'Missing setting: OIDC_ACCOUNT_URL, the account page where users set up their second factor ' +
        '(for Keycloak: https://<host>/realms/<realm>/account). A provider without one: AUTH_INSECURE_DISABLE_2FA=true.',
    );
  /** The account page link with a way back: Keycloak's account console shows "Back to <client>" for referrer and
   *  referrer_uri, when that address is one of the client's redirect URIs (other providers ignore the parameters) */
  const accountLink = (url: string, clientId: string, back: string) => {
    if (!url || !clientId) return url;
    const u = new URL(url);
    u.searchParams.set('referrer', clientId);
    u.searchParams.set('referrer_uri', back);
    return u.toString();
  };
  const config = {
    devMode,
    /** The lab zone: the portal at https://<labDomain>, the services at https://<name>.<labDomain> */
    labDomain,
    portalUrl: devMode ? `http://localhost:${listenPort}` : `https://${labDomain}`,
    /** Where the portal listens (Caddy proxies to it) */
    listenHost,
    listenPort,
    /** The OIDC provider (the realm of Keycloak that AmCAT and AnnoTinder use too); not used in development mode */
    oidcHost: devMode ? '' : env('OIDC_HOST'),
    oidcClientId: devMode ? '' : env('OIDC_CLIENT_ID'),
    oidcClientSecret: devMode ? '' : env('OIDC_CLIENT_SECRET'),
    mfaClaim: mfaClaim(),
    /** Session check (the lab's Authentication standard): the portal asks for offline_access, keeps the refresh token,
     *  and refreshes it at most every OIDC_SESSION_CHECK_INTERVAL while the session is used. When the provider
     *  refuses (signed out in the account console, user disabled), the session ends. Off: no offline_access, and
     *  the sessions are independent of the provider. Never in development mode. */
    sessionCheck: devMode ? false : bool('OIDC_SESSION_CHECK', true),
    sessionCheckInterval: seconds('OIDC_SESSION_CHECK_INTERVAL', 300),
    /** Sensitive actions (the admin page): a login with a second factor at most AUTH_STEP_UP_MAX_AGE ago,
     *  and at most AUTH_STEP_UP_IDLE since the last sensitive action (each one renews it, like GitHub's sudo mode) */
    stepUpMaxAge: seconds('AUTH_STEP_UP_MAX_AGE', 3600),
    stepUpIdle: seconds('AUTH_STEP_UP_IDLE', 15 * 60),
    insecureDisable2fa: flag('AUTH_INSECURE_DISABLE_2FA'),
    insecureDisableEmailVerification: flag('AUTH_INSECURE_DISABLE_EMAIL_VERIFICATION'),
    /** The portal's own sessions: signed out after this long without use, and at most this long in total
     *  (OWASP's idle and absolute timeouts, within NIST SP 800-63B-4's limits for logins with a second factor).
     *  Apps can have their own limits in services.yml. With the session check, the provider can end them earlier. */
    sessionIdle: seconds('AUTH_SESSION_IDLE', 30 * 60),
    sessionMax: seconds('AUTH_SESSION_MAX', 24 * 3600),
    /** The provider's account page, where users change their password and set up their second factor (in Keycloak:
     *  the realm's account console). Required unless AUTH_INSECURE_DISABLE_2FA (the lab's Authentication standard). */
    accountUrl: env('OIDC_ACCOUNT_URL', devMode ? `http://localhost:${listenPort}/` : ''),
    /** The same, for links on the portal's pages: with the way back to the portal (its callback, a registered redirect URI) */
    accountLink: devMode
      ? `http://localhost:${listenPort}/`
      : accountLink(env('OIDC_ACCOUNT_URL', ''), env('OIDC_CLIENT_ID', ''), `https://${labDomain}/callback`),
    /** Files */
    servicesFile: env('SERVICES_FILE', '/config/services.yml'),
    /** admins.yml of v0.1.1 and earlier: read once, to move the admins into the database */
    adminsFile: env('ADMINS_FILE', '/config/admins.yml'),
    /** The first admin: while there are no admins, the verified account with this address becomes admin */
    adminEmail: env('ADMIN_EMAIL', devMode ? 'admin@example.org' : '').toLowerCase(),
    caddyFile: env('CADDY_FILE', '/caddy/Caddyfile'),
    databaseFile: env('DATABASE_FILE', '/data/portal.db'),
    /** A daily copy of the database (empty: none) */
    backupDir: env('BACKUP_DIR', ''),
    /** The address Caddy proxies the portal to */
    portalUpstream: env('PORTAL_UPSTREAM', '127.0.0.1:3000'),
    acmeEmail: env('ACME_EMAIL', ''),
    /** Email (optional): notifications to admins, invitations, and a welcome to new members */
    smtp: process.env.SMTP_HOST
      ? {
          host: env('SMTP_HOST'),
          port: Number(env('SMTP_PORT', '587')),
          user: env('SMTP_USER', ''),
          password: env('SMTP_PASSWORD', ''),
          from: env('SMTP_FROM'),
          /** starttls (port 587, default), tls (port 465), or none (only for a local relay) */
          security: env('SMTP_SECURITY', 'starttls') as 'starttls' | 'tls' | 'none',
        }
      : null,
    /** The daily reminder about pending requests, as HH:MM (server time) */
    reminderTime: env('REMINDER_TIME', '16:00'),
    /** Shown next to the sign-in button: which accounts people can use (depends on the provider) */
    signInHint: env('SIGN_IN_HINT', ''),
    /** Keycloak's actions for setting up a second factor (kc_action), so the portal can link straight to them */
    setupActions: setupActions(devMode ? '' : env('OIDC_HOST')),
    labName: env('LAB_NAME', 'Societal Analytics Lab'),
    /** The realm lets people create an account themselves (then they request membership here) */
    registrationOpen: flag('REGISTRATION_OPEN'),
    /** Only for tests: allows http:// for the OIDC provider, and lets Caddy use its own local certificates */
    allowInsecureIssuer: flag('TEST_ALLOW_HTTP_ISSUER'),
    localCerts: flag('TEST_LOCAL_CERTS'),
  };
  return config;
}

export type Config = ReturnType<typeof loadConfig>;
