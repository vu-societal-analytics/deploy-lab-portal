// services.yml (the services, links, redirects and plans, and the access rules): edited on the server and only read by
// the portal, which never writes it. Everything the portal itself changes (members, admins, invitations, requests)
// is in its database. admins.yml was the list of admins until v0.1.1: it is only read once, to move them into the database.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';

export type Access = 'students' | 'members' | 'admins' | 'public';

/** Requests with an API key: at most this many per minute and per day, per person and per service */
export type Limits = { perMinute: number; perDay: number };

/** What a person may do with their API keys: the limits, and other limits for some services */
export type Plan = Limits & { id: string; name: string; services: Record<string, Limits> };

/** How long a session lasts: idle (seconds without use) and max (seconds since the login) */
export type SessionLimits = { idle: number; max: number };

export type Service = {
  /** The subdomain: <id>.<lab domain> */
  id: string;
  host: string;
  name: string;
  description: string;
  /** Where Caddy sends the requests, e.g. 127.0.0.1:9000 */
  upstream: string;
  /** students: students and lab members; members: lab members; admins: lab admins; public: no lab login (the
   *  service has its own, or is public) */
  access: Access;
  /** required: a login with a second factor (asked when needed); optional (default): any login */
  mfa: 'required' | 'optional';
  /** Optional Caddy settings */
  maxUpload?: string;
  timeout?: string;
  /** Session limits for this app, in seconds, instead of the portal's defaults (AUTH_SESSION_IDLE, AUTH_SESSION_MAX):
   *  e.g. for a notebook server that runs for hours without the user doing anything */
  sessionIdle?: number;
  sessionMax?: number;
  /** The paths scripts can use with an API key made in the portal, e.g. /v1/systemone or /api/*; none: no API access */
  apiPaths: string[];
  /** false: only an API, without a website (e.g. a model): every request needs an API key */
  web: boolean;
  /** Listed on the portal page (also before signing in, except services for admins) */
  show: boolean;
  /** An image in config/icons/ for its card on the portal, e.g. whisper.svg */
  icon?: string;
};

/** A link on the portal to a site elsewhere (e.g. AmCAT on another server): only shown, nothing in Caddy */
export type Link = {
  id: string;
  name: string;
  description: string;
  url: string;
  /** members (default): shown to lab members; everyone: also to people who aren't (yet) */
  show: 'members' | 'everyone';
  icon?: string;
};

/** Icon files: in config/icons/, at most 1 MB */
export const ICON = /^[a-z0-9][a-z0-9._-]*\.(svg|png|jpg|jpeg|webp)$/;
export const ICON_MAX_BYTES = 1024 * 1024;

function icon(file: string, id: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !ICON.test(value)) fail(file, `${id}: icon must be a file name in config/icons/, e.g. ${id}.svg (svg, png, jpg or webp)`);
  return value;
}

/** An old address that now redirects (permanently, keeping the path) to another site, e.g. after a move under lab. */
export type Redirect = { from: string; to: string };

/** A lab admin in admins.yml (until v0.1.1): the account ID (the sub claim of the provider) and a name. */
export type Admin = { sub: string; name: string };

const HOSTNAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const SUBDOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const UPSTREAM = /^[a-zA-Z0-9.-]+:\d{1,5}$/;
const SIZE = /^\d+(\.\d+)?(KB|MB|GB)?$/i;
/** An exact path, or everything under one: /v1/systemone, /api/* */
const API_PATH = /^(\/[A-Za-z0-9._~-]+)*(\/|\/\*)?$/;
/** The size of a request to a service that is only an API, unless max_upload says otherwise */
const API_MAX_UPLOAD = '1MB';
const DURATION = /^\d+(ms|s|m|h)$/;
const SPAN = /^(\d+)(s|m|h|d)$/;
const SPAN_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 } as const;

/** A time span like 30m, 8h or 7d, in seconds */
export function parseSpan(value: unknown): number | undefined {
  const m = SPAN.exec(String(value));
  if (!m || Number(m[1]) <= 0) return undefined;
  return Number(m[1]) * SPAN_SECONDS[m[2] as keyof typeof SPAN_SECONDS];
}

function fail(file: string, message: string): never {
  throw new Error(`${file}: ${message}`);
}

export function parseServices(text: string, labDomain: string, file = 'services.yml'): Service[] {
  const doc = parse(text) ?? {};
  for (const key of Object.keys(doc))
    if (!['services', 'links', 'redirects', 'plans'].includes(key)) fail(file, `unknown section "${key}" (only services, links, redirects and plans)`);
  const entries = doc.services ?? {};
  if (typeof entries !== 'object' || Array.isArray(entries)) fail(file, '"services" must be a map of subdomain names');
  const services: Service[] = [];
  for (const [id, raw] of Object.entries<any>(entries)) {
    if (!SUBDOMAIN.test(id)) fail(file, `"${id}" is not a valid subdomain name`);
    if (!raw || typeof raw !== 'object') fail(file, `${id}: settings missing`);
    const known = ['name', 'description', 'upstream', 'access', 'mfa', 'max_upload', 'timeout', 'session_idle', 'session_max', 'show', 'icon', 'api', 'web'];
    for (const key of Object.keys(raw)) if (!known.includes(key)) fail(file, `${id}: unknown setting "${key}"`);
    const upstream = String(raw.upstream ?? '');
    if (!UPSTREAM.test(upstream)) fail(file, `${id}: upstream must be host:port, e.g. 127.0.0.1:9000`);
    const access = (raw.access ?? 'members') as Access;
    if (!['students', 'members', 'admins', 'public'].includes(access)) fail(file, `${id}: access must be students, members, admins or public`);
    if (access === 'public' && raw.mfa !== undefined) fail(file, `${id}: mfa has no effect with access: public`);
    const mfa = raw.mfa ?? 'optional';
    if (!['required', 'optional'].includes(mfa)) fail(file, `${id}: mfa must be required or optional (whether the service needs a login with a second factor)`);
    const apiPaths = raw.api ?? [];
    if (!Array.isArray(apiPaths) || !apiPaths.every((p) => typeof p === 'string' && p.startsWith('/') && API_PATH.test(p)))
      fail(file, `${id}: api must be a list of paths, e.g. [/v1/systemone] or [/api/*]`);
    if (access === 'public' && apiPaths.length) fail(file, `${id}: api has no effect with access: public (the service handles its own access)`);
    if (raw.web !== undefined && typeof raw.web !== 'boolean') fail(file, `${id}: web must be true or false`);
    if (raw.web === false && !apiPaths.length) fail(file, `${id}: web: false is for a service with only an API: list its paths under api`);
    if (raw.max_upload !== undefined && !SIZE.test(String(raw.max_upload))) fail(file, `${id}: max_upload must be e.g. 2.5GB`);
    if (raw.timeout !== undefined && !DURATION.test(String(raw.timeout))) fail(file, `${id}: timeout must be e.g. 3000s`);
    const span = {} as { session_idle?: number; session_max?: number };
    for (const key of ['session_idle', 'session_max'] as const) {
      if (raw[key] === undefined) continue;
      if (access === 'public') fail(file, `${id}: ${key} has no effect with access: public`);
      span[key] = parseSpan(raw[key]);
      if (span[key] === undefined) fail(file, `${id}: ${key} must be e.g. 30m, 8h or 7d`);
    }
    services.push({
      id,
      host: `${id}.${labDomain}`,
      name: String(raw.name ?? id),
      description: String(raw.description ?? ''),
      upstream,
      access,
      mfa,
      maxUpload: raw.max_upload !== undefined ? String(raw.max_upload) : raw.web === false ? API_MAX_UPLOAD : undefined,
      timeout: raw.timeout !== undefined ? String(raw.timeout) : undefined,
      sessionIdle: span.session_idle,
      sessionMax: span.session_max,
      apiPaths,
      web: raw.web !== false,
      show: raw.show !== false,
      icon: icon(file, id, raw.icon),
    });
  }
  return services;
}

/** The links section of services.yml: sites elsewhere, listed on the portal */
export function parseLinks(text: string, services: Service[], file = 'services.yml'): Link[] {
  const entries = (parse(text) ?? {}).links ?? {};
  if (typeof entries !== 'object' || Array.isArray(entries)) fail(file, '"links" must be a map of names');
  return Object.entries<any>(entries).map(([id, raw]) => {
    if (!SUBDOMAIN.test(id)) fail(file, `links: "${id}" must be a short name (lower case letters, digits and -)`);
    if (services.some((s) => s.id === id)) fail(file, `links: ${id} is already a service`);
    if (!raw || typeof raw !== 'object') fail(file, `links: ${id}: settings missing`);
    for (const key of Object.keys(raw)) if (!['name', 'description', 'url', 'show', 'icon'].includes(key)) fail(file, `links: ${id}: unknown setting "${key}"`);
    let url: URL | undefined;
    try {
      url = new URL(String(raw.url));
    } catch {
      // checked below
    }
    if (!url || url.protocol !== 'https:' || url.username || url.password) fail(file, `links: ${id}: url must be an address like https://amcat.example.org`);
    const show = raw.show ?? 'members';
    if (show !== 'members' && show !== 'everyone') fail(file, `links: ${id}: show must be members or everyone`);
    return { id, name: String(raw.name ?? id), description: String(raw.description ?? ''), url: url.href, show, icon: icon(file, `links: ${id}`, raw.icon) };
  });
}

/** The redirects section of services.yml: old address -> the origin it moved to (https://...). */
export function parseRedirects(text: string, labDomain: string, services: Service[], file = 'services.yml'): Redirect[] {
  const entries = (parse(text) ?? {}).redirects ?? {};
  if (typeof entries !== 'object' || Array.isArray(entries)) fail(file, '"redirects" must be a map of old address: new address');
  const taken = new Set([labDomain, ...services.map((s) => s.host)]);
  return Object.entries<any>(entries).map(([from, to]) => {
    if (!HOSTNAME.test(from)) fail(file, `redirects: "${from}" is not a host name, e.g. whisper.example.org`);
    if (taken.has(from)) fail(file, `redirects: ${from} is already the portal or a service`);
    let url: URL | undefined;
    try {
      url = new URL(String(to));
    } catch {
      // checked below
    }
    if (!url || url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || String(to).replace(/\/$/, '') !== url.origin)
      fail(file, `redirects: ${from} must point to an address like https://whisper.${labDomain}`);
    return { from, to: url.origin };
  });
}

const PLAN = /^[a-z0-9][a-z0-9-]{0,39}$/;

function parseLimits(file: string, where: string, raw: any, base?: Limits): Limits {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(file, `${where}: give per_minute and per_day`);
  const number = (key: string, fallback?: number): number => {
    const value = raw[key] ?? fallback;
    if (!Number.isInteger(value) || value < 1) fail(file, `${where}: ${key} must be a whole number of requests, at least 1`);
    return value;
  };
  return { perMinute: number('per_minute', base?.perMinute), perDay: number('per_day', base?.perDay) };
}

/** The plans section of services.yml: the limits for requests with an API key. "student" and "member" always exist
 *  (what students and lab members get unless an admin gives them another plan); the file can change their limits. */
export function parsePlans(text: string, services: Service[], file = 'services.yml'): Plan[] {
  const entries = (parse(text) ?? {}).plans ?? {};
  if (typeof entries !== 'object' || Array.isArray(entries)) fail(file, '"plans" must be a map of names');
  const plans = new Map<string, Plan>([
    ['student', { id: 'student', name: 'Student', perMinute: 60, perDay: 5000, services: {} }],
    ['member', { id: 'member', name: 'Lab member', perMinute: 120, perDay: 20000, services: {} }],
  ]);
  for (const [id, raw] of Object.entries<any>(entries)) {
    const where = `plans: ${id}`;
    if (!PLAN.test(id)) fail(file, `${where} must be a short name (lower case letters, digits and -)`);
    if (!raw || typeof raw !== 'object') fail(file, `${where}: settings missing`);
    for (const key of Object.keys(raw)) if (!['name', 'per_minute', 'per_day', 'services'].includes(key)) fail(file, `${where}: unknown setting "${key}"`);
    const limits = parseLimits(file, where, raw, plans.get(id));
    const own: Plan['services'] = {};
    for (const [service, value] of Object.entries<any>(raw.services ?? {})) {
      if (!services.some((s) => s.id === service && s.apiPaths.length)) fail(file, `${where}: ${service} is not a service with an api`);
      own[service] = parseLimits(file, `${where}: ${service}`, value, limits);
    }
    plans.set(id, { id, name: String(raw.name ?? plans.get(id)?.name ?? id), ...limits, services: own });
  }
  return [...plans.values()];
}

const ACCOUNT_ID = /^[A-Za-z0-9._:@|-]{1,255}$/;

export function parseAdmins(text: string, file = 'admins.yml'): Admin[] {
  const doc = parse(text) ?? {};
  for (const key of Object.keys(doc)) if (key !== 'admins') fail(file, `unknown section "${key}" (only admins)`);
  const entries = doc.admins ?? {};
  if (typeof entries !== 'object' || Array.isArray(entries)) fail(file, '"admins" must be a map of account ID: name');
  const admins = Object.entries<any>(entries).map(([sub, name]) => {
    if (!ACCOUNT_ID.test(sub)) fail(file, `"${sub}" is not an account ID (shown at the bottom of the portal when signed in)`);
    if (typeof name !== 'string' || !name.trim()) fail(file, `${sub}: give a name, e.g. ${sub}: Jane Doe`);
    return { sub, name: name.trim() };
  });
  if (!admins.length) fail(file, 'at least one admin is needed');
  return admins;
}

/** Reads services.yml, and reads it again when it changes (checked at most every few seconds). */
export class Settings {
  services: Service[] = [];
  links: Link[] = [];
  redirects: Redirect[] = [];
  plans: Plan[] = [];
  private stamp = '';
  private checkedAt = 0;
  onChange?: () => void;

  constructor(private servicesFile: string, private labDomain: string) {
    this.reload(true);
  }

  /** config/icons/, next to services.yml */
  get iconsDir(): string {
    return join(dirname(this.servicesFile), 'icons');
  }

  private currentStamp(): string {
    return String(statSync(this.servicesFile).mtimeMs);
  }

  /** Throws on invalid files at startup; later, an invalid change is logged and the last good settings stay. */
  reload(strict = false) {
    try {
      const text = readFileSync(this.servicesFile, 'utf8');
      const services = parseServices(text, this.labDomain, this.servicesFile);
      const links = parseLinks(text, services, this.servicesFile);
      const redirects = parseRedirects(text, this.labDomain, services, this.servicesFile);
      const plans = parsePlans(text, services, this.servicesFile);
      for (const item of [...services, ...links])
        if (item.icon && !existsSync(join(this.iconsDir, item.icon))) fail(this.servicesFile, `${item.id}: icon ${item.icon} is not in ${this.iconsDir}`);
      this.services = services;
      this.links = links;
      this.redirects = redirects;
      this.plans = plans;
      this.stamp = this.currentStamp();
      this.onChange?.();
    } catch (error) {
      if (strict) throw error;
      console.error(`Settings not reloaded: ${(error as Error).message}`);
      this.stamp = this.currentStamp();
    }
  }

  /** Called on requests: reloads when a file changed. */
  refresh() {
    const now = Date.now();
    if (now - this.checkedAt < 3000) return;
    this.checkedAt = now;
    try {
      if (this.currentStamp() !== this.stamp) this.reload();
    } catch (error) {
      console.error(`Settings not checked: ${(error as Error).message}`);
    }
  }

  /** The most generous limits of all apps and the defaults: how long a session may be kept at all */
  longestSession(defaults: SessionLimits): SessionLimits {
    return {
      idle: Math.max(defaults.idle, ...this.services.map((s) => s.sessionIdle ?? 0)),
      max: Math.max(defaults.max, ...this.services.map((s) => s.sessionMax ?? 0)),
    };
  }

  /** A person's plan: the one an admin gave them, or else the default of their kind (also when the file no longer has it) */
  planOf(type: 'student' | 'member', given?: string | null): Plan {
    return this.plans.find((p) => p.id === given) ?? this.plans.find((p) => p.id === type)!;
  }

  /** The services that scripts can use with an API key */
  get apiServices(): Service[] {
    return this.services.filter((s) => s.apiPaths.length);
  }

  serviceForHost(host: string): Service | undefined {
    return this.services.find((s) => s.host === host.toLowerCase());
  }
}
