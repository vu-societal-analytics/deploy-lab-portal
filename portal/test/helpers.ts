import { loadConfig } from '../src/config.ts';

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
