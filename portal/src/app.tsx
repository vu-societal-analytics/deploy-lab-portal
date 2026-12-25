// The portal's web app: the rules for every page, and the routes (in routes/).
import { Hono } from 'hono';
import { csrf } from 'hono/csrf';
import { secureHeaders } from 'hono/secure-headers';
import { createPortal, type Deps } from './context.js';
import { accessRoutes } from './routes/access.js';
import { accountRoutes } from './routes/account.js';
import { adminRoutes } from './routes/admin.js';
import { apiKeyRoutes } from './routes/apikeys.js';
import { loginRoutes } from './routes/login.js';
import { overviewRoutes } from './routes/overview.js';
import { NotFound } from './views/layout.js';

/** The issuer of sign-ins in development mode (no OIDC provider) */
export const DEV_ISSUER = 'dev';

export function createApp(deps: Deps) {
  const { cfg, settings } = deps;
  const portal = createPortal(deps);
  const app = new Hono();

  app.use('*', async (_c, next) => {
    settings.refresh();
    await next();
  });
  app.use('/static/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'public, max-age=3600');
  });
  // Every page except the icons (which have their own policy) and Caddy's endpoint: no framing, no inline scripts
  const headers = secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      formAction: cfg.oidcHost ? ["'self'", new URL(cfg.oidcHost).origin] : ["'self'"],
      frameAncestors: ["'none'"],
    },
  });
  app.use('*', (c, next) => (/^\/(auth|icons\/|static\/|health$)/.test(c.req.path) ? next() : headers(c, next)));
  // Forms only from the portal itself
  app.use('*', csrf({ origin: cfg.portalUrl }));

  app.get('/health', (c) => c.text('ok'));
  for (const routes of [accessRoutes, loginRoutes, overviewRoutes, accountRoutes, apiKeyRoutes, adminRoutes]) app.route('/', routes(portal));
  app.notFound((c) => c.html(NotFound({ ctx: portal.view() }), 404));
  return app;
}
