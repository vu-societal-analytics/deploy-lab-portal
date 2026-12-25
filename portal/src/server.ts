// Starts the portal: reads the settings, writes the Caddyfile, and serves the portal.
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { Settings } from './settings.js';
import { Oidc } from './oidc.js';
import { Mail } from './mail.js';
import { renderCaddyfile, writeCaddyfile } from './caddy.js';
import { createApp, DEV_ISSUER } from './app.js';
import { checkAdmins, migrateAdminsFile } from './admins.js';

const cfg = loadConfig();
if (cfg.insecureDisable2fa) console.warn('WARNING: AUTH_INSECURE_DISABLE_2FA is on: admin changes and services with mfa: required no longer need a second factor.');
if (cfg.insecureDisableEmailVerification) console.warn('WARNING: AUTH_INSECURE_DISABLE_EMAIL_VERIFICATION is on: unverified email addresses are accepted.');

if (!cfg.devMode && !cfg.sessionCheck) console.warn('OIDC_SESSION_CHECK is off: sessions continue when they are ended at the provider (e.g. a user who is disabled).');
if (cfg.devMode) console.warn('DEVELOPMENT MODE (AUTH_DEV_MODE): no OIDC provider, anyone can sign in as anyone. Only on this computer.');

const settings = new Settings(cfg.servicesFile, cfg.labDomain);
// In development mode there is no Caddy: no Caddyfile
const caddy = () => {
  if (cfg.devMode) return;
  if (writeCaddyfile(cfg.caddyFile, renderCaddyfile(settings.services, cfg, settings.redirects))) console.log(`Caddyfile written: ${settings.services.length} service(s), ${settings.redirects.length} redirect(s)`);
};
caddy();
settings.onChange = caddy;

let db: Db;
try {
  db = new Db(cfg.databaseFile);
} catch (error) {
  // In development mode the database only holds test data: starting over is the easy way
  if (cfg.devMode) throw new Error(`${(error as Error).message}. Development mode: delete dev/.work to start over.`);
  throw error;
}

// The provider may not be reachable yet (e.g. both start at the same time): keep trying
let oidc: Oidc | undefined;
for (let attempt = 1; !oidc && !cfg.devMode; attempt++) {
  try {
    oidc = await Oidc.create(cfg);
  } catch (error) {
    console.error(`OIDC provider not reachable (${(error as Error).message}), retrying (${attempt})`);
    await new Promise((r) => setTimeout(r, Math.min(30, attempt * 2) * 1000));
  }
}

const issuer = oidc?.issuer ?? DEV_ISSUER;
const moved = migrateAdminsFile(db, cfg.adminsFile, issuer);
if (moved) console.log(`${moved} admin(s) moved from ${cfg.adminsFile} into the portal (Admin page, Admins): that file is no longer used, and can be deleted`);
checkAdmins(db, cfg.adminEmail);
const mail = new Mail(cfg, db, () => db.notifiedAdminEmails());
const app = new Hono();
app.use('/static/*', serveStatic({ root: './public', rewriteRequestPath: (p) => p.replace(/^\/static/, '') }));
app.route('/', createApp({ cfg, db, settings, oidc, issuer, mail }));

const backup = () => {
  if (!cfg.backupDir) return;
  try {
    const file = db.backup(cfg.backupDir);
    if (file) console.log(`Database copied to ${file}`);
  } catch (error) {
    console.error(`Database backup failed: ${(error as Error).message}`);
  }
};
backup();
setInterval(() => {
  const longest = settings.longestSession({ idle: cfg.sessionIdle, max: cfg.sessionMax });
  // Expired sessions are not revoked at the provider: that would also end the browser's sign-in session there
  // (see revoke in oidc.ts). The provider's own limits for this client end them.
  db.purge(longest.idle, longest.max);
  backup();
}, 3600_000).unref();
setInterval(() => {
  settings.refresh();
  void mail.tick();
}, 60_000).unref();

serve({ fetch: app.fetch, hostname: cfg.listenHost, port: cfg.listenPort }, (info) =>
  console.log(`Lab portal on ${cfg.portalUrl} (listening on ${info.address}:${info.port})`),
);
