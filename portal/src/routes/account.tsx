/** @jsxImportSource hono/jsx */
// The user's own pages: the profile, and two-factor sign-in (setting it up is in login.tsx: a trip to the provider).
import { Hono } from 'hono';
import type { SetupMethod } from '../config.js';
import { idOf, type Portal } from '../context.js';
import { NeedsMfa, ProfilePage, TwoFactorPage, type SetupResult } from '../views/account.js';

export const profileField = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, 200);

export function accountRoutes(portal: Portal) {
  const { cfg, db, settings, url, returnUrl, loginUrl, session, serviceName, view } = portal;
  const app = new Hono();

  app.get('/profile', async (c) => {
    const s = await session(c);
    const user = s && db.getUser(idOf(s));
    if (!user) return c.redirect(loginUrl(url('/profile')), 302);
    return c.html(<ProfilePage ctx={view(s)} user={user} place={portal.kind(s) ? db.placeOf(idOf(s)) : undefined} saved={c.req.query('saved') === '1'} />);
  });

  // Institution and department: optional, for the admins
  app.post('/profile', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(url('/profile')), 302);
    const body = await c.req.parseBody();
    db.setProfile(idOf(s), { institution: profileField(body.institution), department: profileField(body.department) });
    return c.redirect('/profile?saved=1', 302);
  });

  app.get('/two-factor', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(url('/two-factor')), 302);
    const result = c.req.query('set-up') as SetupResult;
    return c.html(
      <TwoFactorPage
        ctx={view(s)}
        active={!!s.has_mfa}
        methods={(['passkey', 'app'] as SetupMethod[]).filter((m) => cfg.setupActions[m])}
        result={['done', 'cancelled', 'failed'].includes(result) ? result : undefined}
        confirmUrl={loginUrl(url('/'), 'mfa')}
      />,
    );
  });

  // "Don't show this again" on the overview
  app.post('/two-factor/later', async (c) => {
    const s = await session(c);
    if (s) db.closeMfaAdvice(idOf(s));
    return c.redirect('/', 302);
  });

  // A service (or the admin page) that requires a second factor sends people here
  app.get('/mfa', async (c) => {
    const rd = returnUrl(c.req.query('rd'));
    const service = settings.serviceForHost(new URL(rd).hostname);
    const s = await session(c);
    return c.html(<NeedsMfa ctx={view(s)} serviceName={serviceName(service, s)} retryUrl={loginUrl(rd, 'mfa')} afterRetry={c.req.query('retried') === '1'} />);
  });

  return app;
}
