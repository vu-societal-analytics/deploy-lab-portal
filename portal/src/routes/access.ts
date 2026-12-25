// The authorization endpoint for Caddy (forward_auth): may this request go to the service? Only reachable from Caddy,
// not through the portal's site. Browsers come with the login cookie; scripts with an API key.
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { hash, isApiPath, keyFrom } from '../apikeys.js';
import { decide } from '../authz.js';
import { idOf, now, personOf, type Portal } from '../context.js';
import { RateLimiter } from '../limits.js';
import type { Service } from '../settings.js';

export function accessRoutes(portal: Portal) {
  const { cfg, db, settings, membership, rules, session, loginUrl, url, verified } = portal;
  const limiter = new RateLimiter(db);
  const app = new Hono();

  /** Errors for scripts: JSON, and never a redirect to a login page */
  const refuse = (c: Context, status: ContentfulStatusCode, type: string, message: string) => {
    if (status === 401) c.header('WWW-Authenticate', 'Bearer');
    return c.json({ error: { type, message } }, status);
  };

  const allow = (c: Context, who: { sub: string; email: string; email_verified: number }) => {
    c.header('X-Auth-Request-User', who.sub);
    // An address that isn't verified may be someone else's: the service then only gets the account ID
    if (verified(who)) c.header('X-Auth-Request-Email', who.email);
    return c.body(null, 200);
  };

  function withKey(c: Context, service: Service, uri: string, secret: string) {
    const key = db.apiKeyByHash(hash(secret));
    const user = key && db.getUser(idOf(key));
    if (!key || !user) return refuse(c, 401, 'invalid_api_key', `This API key is not valid (any more). Make a new one: ${url('/api-keys')}`);
    if (!isApiPath(service, uri))
      return refuse(c, 403, 'not_allowed', service.apiPaths.length ? `API keys only work for: ${service.apiPaths.join(', ')}` : `${service.name} can't be used with an API key.`);
    if (!key.services.split(' ').includes(service.id)) return refuse(c, 403, 'not_allowed', `This API key was not made for ${service.name}.`);
    // The same rules as for the person who made the key, as they are now
    const decision = decide(service, { ...idOf(key), hasMfa: !!key.has_mfa }, membership, rules);
    if (decision.result === 'mfa')
      return refuse(c, 403, 'second_factor_required', `${service.name} needs an API key that was made after signing in with a second factor.`);
    if (decision.result !== 'allow') return refuse(c, 403, 'not_allowed', `Your account has no access to ${service.name} (any more).`);

    const place = db.placeOf(key);
    const plan = settings.planOf(membership.isAdmin({ ...idOf(key), hasMfa: false }) ? 'member' : (place?.type ?? 'student'), place?.plan);
    const limit = limiter.take(key, service.id, plan.services[service.id] ?? plan);
    c.header('X-RateLimit-Limit', String(limit.limit));
    c.header('X-RateLimit-Remaining', String(limit.remaining));
    c.header('X-RateLimit-Reset', String(limit.reset));
    if (!limit.allowed) {
      c.header('Retry-After', String(limit.reset));
      return refuse(c, 429, 'rate_limit_exceeded', `At most ${limit.limit} requests per ${limit.period} to ${service.name}. Try again in ${limit.reset} seconds.`);
    }
    if (now() - (key.last_used ?? 0) > 60) db.touchApiKey(key.id);
    return allow(c, user);
  }

  app.get('/auth', async (c) => {
    const host = (c.req.header('X-Forwarded-Host') ?? '').toLowerCase();
    const uri = c.req.header('X-Forwarded-Uri') ?? '/';
    const service = settings.serviceForHost(host);
    if (!service) return c.text('Unknown service', 403);

    // A request with an API key is only judged by that key, also when a browser sends a login cookie along
    const key = keyFrom(c.req.header('Authorization'));
    if (key) return withKey(c, service, uri, key);
    const needsKey = () => refuse(c, 401, 'api_key_required', `Send an API key: "Authorization: Bearer lab_...". Make one: ${url('/api-keys')}`);
    if (!service.web) return needsKey();

    const s = await session(c, { idle: service.sessionIdle ?? cfg.sessionIdle, max: service.sessionMax ?? cfg.sessionMax });
    const original = `https://${host}${uri.startsWith('/') ? uri : '/'}`;
    const decision = decide(service, s ? personOf(s) : null, membership, rules);
    switch (decision.result) {
      case 'allow':
        return s ? allow(c, s) : c.body(null, 200);
      case 'login':
        // Scripts get an answer they can read; browsers the login page
        return isApiPath(service, uri) && !c.req.header('Accept')?.includes('text/html') ? needsKey() : c.redirect(loginUrl(original), 302);
      case 'mfa':
        return c.redirect(url(`/mfa?rd=${encodeURIComponent(original)}`), 302);
      default:
        return c.redirect(url(`/access?service=${encodeURIComponent(service.id)}`), 302);
    }
  });

  return app;
}
