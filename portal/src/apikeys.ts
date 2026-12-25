// API keys: how they look, and which requests they are good for. A key is lab_ and 43 random characters; the database
// only has its hash, so a key is shown once. (Unlike a password, a random key needs no slow hash.)
import { createHash, randomBytes } from 'node:crypto';
import type { Service } from './settings.js';

export const KEY_PREFIX = 'lab_';
export const MAX_KEYS = 10;
/** How long a key can be valid, in days */
export const KEY_DAYS = [30, 90, 180];

/** The hash of a session token or an API key: what the database stores */
export const hash = (secret: string) => createHash('sha256').update(secret).digest('hex');

export function newApiKey() {
  const key = KEY_PREFIX + randomBytes(32).toString('base64url');
  return { key, hash: hash(key), id: randomBytes(9).toString('base64url'), hint: `${key.slice(0, 8)}…${key.slice(-4)}` };
}

/** The key in an Authorization header (Bearer lab_...); undefined when it holds something else */
export function keyFrom(authorization: string | undefined): string | undefined {
  const m = /^bearer\s+(lab_\S*)\s*$/i.exec(authorization ?? '');
  return m?.[1];
}

/** Whether a request (its path and query, as Caddy received them) is on one of the service's API paths. Paths that a
 *  service could read differently than the portal does (encoded characters, .., //, ;) are never API paths. */
export function isApiPath(service: Service, uri: string): boolean {
  const path = uri.split(/[?#]/, 1)[0];
  if (!/^\/[A-Za-z0-9._~\/:@!$&'()*+,=-]*$/.test(path) || path.includes('//') || /(^|\/)\.\.?(\/|$)/.test(path)) return false;
  return service.apiPaths.some((p) => (p.endsWith('/*') ? path.startsWith(p.slice(0, -1)) : path === p));
}
