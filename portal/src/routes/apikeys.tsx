/** @jsxImportSource hono/jsx */
// API keys for scripts: users make and revoke their own. What a key can do is decided at every request (access.ts).
import { Hono, type Context } from 'hono';
import { KEY_DAYS, MAX_KEYS, newApiKey } from '../apikeys.js';
import { decide } from '../authz.js';
import { idOf, now, personOf, type Portal } from '../context.js';
import { dayOf, type SessionRow } from '../db.js';
import type { Service } from '../settings.js';
import { ApiKeysPage, type KeysProblem } from '../views/apikeys.js';
import { Message } from '../views/layout.js';

export function apiKeyRoutes(portal: Portal) {
  const { db, settings, membership, rules, url, loginUrl, session, kind, recentLogin, view } = portal;
  const app = new Hono();

  /** The services this person can use with a key; also those that only lack a second factor */
  const servicesFor = (s: SessionRow): Service[] =>
    settings.apiServices.filter((sv) => ['allow', 'mfa'].includes(decide(sv, personOf(s), membership, rules).result));

  /** The person, if they are in the lab; otherwise where to send them */
  async function user(c: Context): Promise<SessionRow | Response> {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(url('/api-keys')), 302);
    if (!kind(s)) return c.html(<Message ctx={view(s)} title="API keys"><p>API keys are for students and members of the lab. <a href="/">Request membership</a></p></Message>, 403);
    return s;
  }

  function page(c: Context, s: SessionRow, extra: { created?: { key: string; name: string }; problem?: KeysProblem } = {}) {
    const id = idOf(s);
    c.header('Cache-Control', 'no-store');
    return c.html(
      <ApiKeysPage
        ctx={view(s)}
        keys={db.apiKeysOf(id)}
        services={servicesFor(s)}
        plan={settings.planOf(kind(s)!, db.placeOf(id)?.plan)}
        today={new Map(db.usageOn(id, dayOf()).map((u) => [u.service, u.requests]))}
        hasMfa={!!s.has_mfa || rules.insecureDisable2fa}
        recent={recentLogin(s, false)}
        signInUrl={loginUrl(url('/api-keys'), 'recent')}
        {...extra}
      />,
      extra.problem ? 400 : 200,
    );
  }

  app.get('/api-keys', async (c) => {
    const s = await user(c);
    return s instanceof Response ? s : page(c, s);
  });

  app.post('/api-keys', async (c) => {
    const s = await user(c);
    if (s instanceof Response) return s;
    if (!recentLogin(s, false)) return page(c, s, { problem: 'not-recent' });
    const body = await c.req.parseBody({ all: true });
    const name = String(body.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 100);
    const asked = [body.service ?? []].flat().map(String);
    const services = servicesFor(s).filter((sv) => asked.includes(sv.id) && decide(sv, personOf(s), membership, rules).result === 'allow');
    const days = Number(body.days);
    if (!name) return page(c, s, { problem: 'name' });
    if (!services.length) return page(c, s, { problem: 'services' });
    if (!KEY_DAYS.includes(days)) return page(c, s, { problem: 'days' });
    if (db.apiKeysOf(idOf(s)).length >= MAX_KEYS) return page(c, s, { problem: 'too-many' });

    const { key, hash, id, hint } = newApiKey();
    db.transaction(() => {
      db.addApiKey({ id, ...idOf(s), name, hint, services: services.map((sv) => sv.id).join(' '), has_mfa: s.has_mfa, expires_at: now() + days * 86400 }, hash);
      db.log(s.email, 'made an API key', `${name} (${services.map((sv) => sv.id).join(', ')})`);
    });
    return page(c, s, { created: { key, name } });
  });

  app.post('/api-keys/revoke', async (c) => {
    const s = await user(c);
    if (s instanceof Response) return s;
    const name = db.removeApiKey(idOf(s), String((await c.req.parseBody()).id ?? ''));
    if (name) db.log(s.email, 'revoked an API key', name);
    return c.redirect('/api-keys', 302);
  });

  return app;
}
