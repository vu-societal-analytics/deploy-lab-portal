import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, DEV_ISSUER } from '../src/app.tsx';
import { loadConfig } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { Mail } from '../src/mail.ts';
import { Settings } from '../src/settings.ts';

/** loadConfig with only these settings in the environment (the portal's own settings are cleared first) */
export function configWith(vars: Record<string, string>) {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(AUTH_|PORTAL_|LAB_|OIDC_|SMTP_)/.test(k)) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    return loadConfig();
  } finally {
    process.env = saved;
  }
}

/** The portal in development mode: sign in as anyone. boss@x.org is the first admin; emails end up in `sent`. */
export function devPortal(services = 'services: {}\n', vars: Record<string, string> = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'portal-dev-')), 'services.yml');
  writeFileSync(file, services);
  const cfg = configWith({ AUTH_DEV_MODE: 'true', SERVICES_FILE: file, ADMIN_EMAIL: 'boss@x.org', ...vars });
  const db = new Db(':memory:');
  const sent: { to: string[]; subject: string; text: string }[] = [];
  const mail = new Mail(cfg, db, () => db.notifiedAdminEmails());
  (mail as any).send = async (to: string[], subject: string, text: string) => void sent.push({ to, subject, text });
  const app = createApp({ cfg, db, settings: new Settings(cfg.servicesFile, cfg.labDomain), issuer: DEV_ISSUER, mail });
  /** Submits a form; h: the headers of signIn */
  const post = (h: Record<string, string>, path: string, body: Record<string, string> = {}) =>
    app.request(path, {
      method: 'POST',
      headers: { Origin: cfg.portalUrl, 'Content-Type': 'application/x-www-form-urlencoded', ...h },
      body: new URLSearchParams(body).toString(),
    });
  /** Signs in (with a second factor, unless mfa is false); returns the headers for the next requests */
  const signIn = async (email: string, mfa = true) => {
    const res = await post({}, '/login', { email, ...(mfa && { mfa: 'on' }) });
    return { Cookie: res.headers.get('set-cookie')!.split(';')[0] };
  };
  const page = async (h: Record<string, string>, path: string) => (await app.request(path, { headers: h })).text();
  const id = (email: string) => ({ iss: DEV_ISSUER, sub: email });
  return { app, db, sent, signIn, post, page, id };
}
