// The portal's own data, in one SQLite file in ./data: everything the portal itself changes.
//   users        everyone who signed in, by issuer + account ID (iss, sub), with their current email address, and
//                what they tell about themselves (institution, department: only information for the admins)
//   members      lab members and students (approved by an admin, or joined through an invitation), with their course,
//                end date and plan
//   admins       lab admins (by account; the first one from ADMIN_EMAIL), and whether they get request emails
//   admin_invitations  email addresses invited as admin: the first sign-in with that verified address
//   invitations  email addresses an admin invited: the first sign-in with that verified address becomes a member
//   requests     membership requests
//   sessions     sign-ins (the cookie holds a random token; only its hash is stored), and logins in progress
//   api_keys     keys for scripts (only their hashes), and api_usage: requests per person, service and day
//   log          who changed what
// A daily copy (without sessions) goes to ./backups, which the server's backup picks up.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, renameSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MemberType } from './authz.js';

/** A person, as the provider identifies them: the issuer and the account ID (sub) */
export type Id = { iss: string; sub: string };

export type UserRow = Id & {
  email: string;
  email_verified: number;
  name: string | null;
  institution: string | null;
  department: string | null;
  first_login: number;
  last_login: number;
  /** The user closed the advice to add a second factor */
  mfa_advice_off: number;
};

/** What users tell about themselves (optional, for the admins) */
export type Profile = { institution: string; department: string };

/** What an admin decides about someone in the lab */
export type Place = {
  type: MemberType;
  /** For students: their course */
  course: string | null;
  /** Access ends at this time; null: no end */
  ends_at: number | null;
  /** A plan from services.yml instead of the default of their type */
  plan: string | null;
};
export const MEMBER: Place = { type: 'member', course: null, ends_at: null, plan: null };

export type MemberRow = Id & Place & {
  email: string;
  name: string | null;
  institution: string | null;
  department: string | null;
  last_login: number;
  added_by: string;
  added_at: number;
};

/** A lab admin; email and name are missing until they signed in once */
export type AdminRow = Id & { email: string | null; name: string | null; notify: number; added_by: string; added_at: number };

export type AdminInvitationRow = { email: string; added_by: string; added_at: number };

/** One page of a longer list */
export type Page<T> = { rows: T[]; total: number; page: number; pages: number };
export const PAGE_SIZE = 50;

export type InvitationRow = Place & { email: string; name: string; added_by: string; added_at: number };

export type RequestRow = Id & {
  id: number;
  email: string;
  email_verified: number;
  institution: string | null;
  department: string | null;
  name: string;
  message: string;
  status: 'pending' | 'approved' | 'rejected';
  created_at: number;
  decided_by: string | null;
  decided_at: number | null;
};

export type SessionRow = Id & {
  id: string;
  email: string;
  email_verified: number;
  has_mfa: number;
  auth_at: number;
  /** The start of the window for sensitive actions: the login, or the last sensitive action */
  step_up_at: number;
  id_token: string;
  /** The offline refresh token (session check), or '' */
  refresh_token: string;
  /** The last session check with the provider */
  checked_at: number;
  created_at: number;
  last_seen: number;
};

/** A trip to the provider in progress.
 *  login: signing in; offline: the silent second step, for the offline token of the session check; offline-login:
 *  the same with the login page, when the silent step wasn't possible; setup: setting up a second factor */
export type LoginStage = 'login' | 'offline' | 'offline-login' | 'setup';
export type LoginRow = {
  state: string;
  nonce: string;
  verifier: string;
  rd: string;
  step_up: number;
  created_at: number;
  stage: LoginStage;
  /** For the second step: what the first one found (JSON) */
  first: string;
};

export type ApiKeyRow = Id & {
  id: string;
  name: string;
  /** The start and the end of the key, to recognize it */
  hint: string;
  /** The services it can use, separated by spaces */
  services: string;
  /** Made in a session with a second factor: needed for services with mfa: required */
  has_mfa: number;
  created_at: number;
  expires_at: number;
  last_used: number | null;
};

export type UsageRow = { service: string; requests: number; refused: number };

export type LogRow = { at: number; actor: string; action: string; subject: string };

const SCHEMA_VERSION = 5;
const now = () => Math.floor(Date.now() / 1000);
/** The day in the server's time zone, YYYY-MM-DD */
export const dayOf = (t = now()) => new Date(t * 1000).toLocaleDateString('sv');

export class Db {
  private db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    const version = this.version();
    const empty = !this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table'`).get();
    // From v0.1.0 (version 2): only the sessions changed, so they start over (everyone signs in again once);
    // users, members, invitations, requests and the log stay
    if (!empty && version === 2) this.db.exec('DROP INDEX IF EXISTS sessions_sid; DROP TABLE sessions; PRAGMA user_version = 3;');
    // From v0.1.1 (version 3): institution and department; the admins (new tables, created below)
    if (!empty && this.version() === 3)
      this.db.exec('ALTER TABLE users ADD COLUMN institution TEXT; ALTER TABLE users ADD COLUMN department TEXT; PRAGMA user_version = 4;');
    // From v0.2.0 (version 4): students, courses, end dates and plans; everyone who is a member stays a lab member
    if (!empty && this.version() === 4)
      this.db.exec(`
        BEGIN;
        ALTER TABLE users ADD COLUMN mfa_advice_off INTEGER NOT NULL DEFAULT 0;
        ${['members', 'invitations']
          .map(
            (t) => `ALTER TABLE ${t} ADD COLUMN type TEXT NOT NULL DEFAULT 'member'; ALTER TABLE ${t} ADD COLUMN course TEXT;
              ALTER TABLE ${t} ADD COLUMN ends_at INTEGER; ALTER TABLE ${t} ADD COLUMN plan TEXT;`,
          )
          .join('\n')}
        DROP TABLE logins;
        PRAGMA user_version = 5;
        COMMIT;`);
    if (!empty && this.version() !== SCHEMA_VERSION)
      throw new Error(`${file} has database version ${this.version()}, this portal needs ${SCHEMA_VERSION}: see the README (Updates)`);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL, email_verified INTEGER NOT NULL, name TEXT,
        first_login INTEGER NOT NULL, last_login INTEGER NOT NULL, institution TEXT, department TEXT,
        mfa_advice_off INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (iss, sub));
      CREATE INDEX IF NOT EXISTS users_email ON users (email);
      CREATE TABLE IF NOT EXISTS members (
        iss TEXT NOT NULL, sub TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL,
        type TEXT NOT NULL DEFAULT 'member', course TEXT, ends_at INTEGER, plan TEXT,
        PRIMARY KEY (iss, sub), FOREIGN KEY (iss, sub) REFERENCES users (iss, sub));
      CREATE TABLE IF NOT EXISTS admins (
        iss TEXT NOT NULL, sub TEXT NOT NULL, notify INTEGER NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL,
        PRIMARY KEY (iss, sub));
      CREATE TABLE IF NOT EXISTS admin_invitations (email TEXT PRIMARY KEY, added_by TEXT NOT NULL, added_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS invitations (
        email TEXT PRIMARY KEY, name TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL,
        type TEXT NOT NULL DEFAULT 'member', course TEXT, ends_at INTEGER, plan TEXT);
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT, iss TEXT NOT NULL, sub TEXT NOT NULL, name TEXT NOT NULL,
        message TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_by TEXT, decided_at INTEGER,
        FOREIGN KEY (iss, sub) REFERENCES users (iss, sub));
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, iss TEXT NOT NULL, sub TEXT NOT NULL, email TEXT NOT NULL,
        email_verified INTEGER NOT NULL, has_mfa INTEGER NOT NULL, auth_at INTEGER NOT NULL, step_up_at INTEGER NOT NULL, id_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL, checked_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_sub ON sessions (iss, sub);
      CREATE TABLE IF NOT EXISTS logins (
        state TEXT PRIMARY KEY, nonce TEXT NOT NULL, verifier TEXT NOT NULL, rd TEXT NOT NULL,
        step_up INTEGER NOT NULL, created_at INTEGER NOT NULL, stage TEXT NOT NULL, first TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, iss TEXT NOT NULL, sub TEXT NOT NULL, name TEXT NOT NULL, hint TEXT NOT NULL,
        services TEXT NOT NULL, has_mfa INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, last_used INTEGER,
        FOREIGN KEY (iss, sub) REFERENCES users (iss, sub));
      CREATE INDEX IF NOT EXISTS api_keys_sub ON api_keys (iss, sub);
      CREATE TABLE IF NOT EXISTS api_usage (
        iss TEXT NOT NULL, sub TEXT NOT NULL, service TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL,
        refused INTEGER NOT NULL, PRIMARY KEY (iss, sub, service, day));
      CREATE TABLE IF NOT EXISTS log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        subject TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  private version(): number {
    return (this.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  }

  private inTransaction = false;
  /** Runs fn in one transaction (all or nothing); inside another transaction, fn simply becomes part of it. */
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.inTransaction = true;
    try {
      return this.run(fn);
    } finally {
      this.inTransaction = false;
    }
  }
  private run<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // ---- Users: everyone who signed in (just in time, at every login)
  /** At a login: the user with the provider's email address, verification and name (an empty name keeps the known one) */
  upsertUser(id: Id, email: string, emailVerified: boolean, name = '') {
    const t = now();
    this.db
      .prepare(
        `INSERT INTO users (iss, sub, email, email_verified, name, first_login, last_login) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT (iss, sub) DO UPDATE SET email = excluded.email, email_verified = excluded.email_verified,
           name = COALESCE(excluded.name, users.name), last_login = excluded.last_login`,
      )
      .run(id.iss, id.sub, email, emailVerified ? 1 : 0, name || null, t, t);
  }
  /** At a session check: the provider's current email address, verification and name, also in the user's sessions */
  updateUser(id: Id, email: string, emailVerified: boolean, name = '') {
    this.transaction(() => {
      this.db
        .prepare(`UPDATE users SET email = ?, email_verified = ?, name = COALESCE(?, name) WHERE iss = ? AND sub = ?`)
        .run(email, emailVerified ? 1 : 0, name || null, id.iss, id.sub);
      this.db.prepare(`UPDATE sessions SET email = ?, email_verified = ? WHERE iss = ? AND sub = ?`).run(email, emailVerified ? 1 : 0, id.iss, id.sub);
    });
  }
  getUser(id: Id): UserRow | undefined {
    return this.db.prepare(`SELECT * FROM users WHERE iss = ? AND sub = ?`).get(id.iss, id.sub) as UserRow | undefined;
  }
  /** The name, if none is known yet (from a request or an invitation) */
  setUserName(id: Id, name: string, overwrite = false) {
    this.db
      .prepare(`UPDATE users SET name = ? WHERE iss = ? AND sub = ?${overwrite ? '' : ' AND name IS NULL'}`)
      .run(name, id.iss, id.sub);
  }
  /** Someone who signed in with this address, verified by the provider */
  userByVerifiedEmail(email: string): UserRow | undefined {
    return this.db.prepare(`SELECT * FROM users WHERE email = ? AND email_verified = 1 ORDER BY last_login DESC LIMIT 1`).get(email) as
      | UserRow
      | undefined;
  }
  /** What the user tells about themselves (both optional) */
  setProfile(id: Id, p: Profile) {
    this.db
      .prepare(`UPDATE users SET institution = ?, department = ? WHERE iss = ? AND sub = ?`)
      .run(p.institution || null, p.department || null, id.iss, id.sub);
  }

  /** The advice to add a second factor: closed by the user */
  closeMfaAdvice(id: Id) {
    this.db.prepare(`UPDATE users SET mfa_advice_off = 1 WHERE iss = ? AND sub = ?`).run(id.iss, id.sub);
  }

  // ---- Admins (by account), and admin invitations (by email address, until the first sign-in)
  isAdmin(id: Id): boolean {
    return !!this.db.prepare(`SELECT 1 FROM admins WHERE iss = ? AND sub = ?`).get(id.iss, id.sub);
  }
  admins(): AdminRow[] {
    return this.db
      .prepare(
        `SELECT a.iss, a.sub, u.email, u.name, a.notify, a.added_by, a.added_at
         FROM admins a LEFT JOIN users u USING (iss, sub) ORDER BY COALESCE(u.name, u.email, a.sub)`,
      )
      .all() as AdminRow[];
  }
  /** Admins are always members too */
  addAdmin(id: Id, by: string) {
    this.transaction(() => {
      this.db.prepare(`INSERT OR IGNORE INTO admins VALUES (?,?,1,?,?)`).run(id.iss, id.sub, by, now());
      if (this.db.prepare(`SELECT 1 FROM users WHERE iss = ? AND sub = ?`).get(id.iss, id.sub)) this.addMember(id, by, { ...MEMBER, plan: this.placeOf(id)?.plan ?? null });
    });
  }
  removeAdmin(id: Id): boolean {
    return Number(this.db.prepare(`DELETE FROM admins WHERE iss = ? AND sub = ?`).run(id.iss, id.sub).changes) > 0;
  }
  setAdminNotify(id: Id, notify: boolean) {
    this.db.prepare(`UPDATE admins SET notify = ? WHERE iss = ? AND sub = ?`).run(notify ? 1 : 0, id.iss, id.sub);
  }
  /** Where membership requests are announced: the admins who chose to get them */
  notifiedAdminEmails(): string[] {
    return this.admins().filter((a) => a.notify && a.email).map((a) => a.email!);
  }
  adminInvitations(): AdminInvitationRow[] {
    return this.db.prepare(`SELECT * FROM admin_invitations ORDER BY added_at`).all() as AdminInvitationRow[];
  }
  getAdminInvitation(email: string): AdminInvitationRow | undefined {
    return this.db.prepare(`SELECT * FROM admin_invitations WHERE email = ?`).get(email) as AdminInvitationRow | undefined;
  }
  addAdminInvitation(email: string, by: string) {
    this.db.prepare(`INSERT OR REPLACE INTO admin_invitations VALUES (?,?,?)`).run(email, by, now());
  }
  removeAdminInvitation(email: string): boolean {
    return Number(this.db.prepare(`DELETE FROM admin_invitations WHERE email = ?`).run(email).changes) > 0;
  }

  // ---- Members: lab members and students
  /** Someone's place in the lab, also when it has ended */
  placeOf(id: Id): Place | undefined {
    return this.db.prepare(`SELECT type, course, ends_at, plan FROM members WHERE iss = ? AND sub = ?`).get(id.iss, id.sub) as Place | undefined;
  }
  /** What someone is now: null when they are not in the lab, or their end date has passed */
  typeOf(id: Id): MemberType | null {
    const place = this.placeOf(id);
    return place && (place.ends_at === null || place.ends_at > now()) ? place.type : null;
  }
  isMember(id: Id): boolean {
    return this.typeOf(id) !== null;
  }
  private memberSelect = `SELECT m.iss, m.sub, u.email, u.name, u.institution, u.department, u.last_login, m.added_by, m.added_at,
      m.type, m.course, m.ends_at, m.plan
    FROM members m JOIN users u USING (iss, sub)`;
  /** One page of the members, optionally only one type, and only those whose name, email address, institution,
   *  department or course contains q */
  members(q = '', page = 1, type?: MemberType): Page<MemberRow> {
    const conditions: string[] = [];
    const args: string[] = [];
    if (q) {
      const text = ['u.name', 'u.email', 'u.institution', 'u.department', 'm.course'].map((f) => `COALESCE(${f}, '')`).join(` || ' ' || `);
      conditions.push(`(${text}) LIKE ? ESCAPE '\\'`);
      args.push(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    }
    if (type) {
      conditions.push('m.type = ?');
      args.push(type);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM members m JOIN users u USING (iss, sub) ${where}`).get(...args) as { n: number }).n);
    return this.page(total, page, (offset) =>
      this.db.prepare(`${this.memberSelect} ${where} ORDER BY COALESCE(u.name, u.email) LIMIT ? OFFSET ?`).all(...args, PAGE_SIZE, offset) as MemberRow[],
    );
  }
  /** The courses in use, to choose from */
  courses(): string[] {
    const rows = this.db.prepare(`SELECT course FROM members WHERE course IS NOT NULL UNION SELECT course FROM invitations WHERE course IS NOT NULL ORDER BY course`).all();
    return rows.map((r) => String(r.course));
  }
  /** The person in the lab with this address, verified: anyone could have typed an address that isn't */
  memberByVerifiedEmail(email: string): MemberRow | undefined {
    return this.db.prepare(`${this.memberSelect} WHERE u.email = ? AND u.email_verified = 1 ORDER BY u.last_login DESC LIMIT 1`).get(email) as MemberRow | undefined;
  }
  private page<T>(total: number, page: number, rows: (offset: number) => T[]): Page<T> {
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
    return { rows: rows((p - 1) * PAGE_SIZE), total, page: p, pages };
  }
  member(id: Id): MemberRow | undefined {
    return this.db.prepare(`${this.memberSelect} WHERE m.iss = ? AND m.sub = ?`).get(id.iss, id.sub) as MemberRow | undefined;
  }
  /** Adds someone to the lab, or gives them another place in it */
  addMember(id: Id, by: string, place: Place = MEMBER) {
    this.db
      .prepare(
        `INSERT INTO members (iss, sub, added_by, added_at, type, course, ends_at, plan) VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT (iss, sub) DO UPDATE SET type = excluded.type, course = excluded.course, ends_at = excluded.ends_at, plan = excluded.plan`,
      )
      .run(id.iss, id.sub, by, now(), place.type, place.course, place.ends_at, place.plan);
  }
  /** Removes someone from the lab, with their API keys */
  removeMember(id: Id): boolean {
    this.db.prepare(`DELETE FROM api_keys WHERE iss = ? AND sub = ?`).run(id.iss, id.sub);
    return Number(this.db.prepare(`DELETE FROM members WHERE iss = ? AND sub = ?`).run(id.iss, id.sub).changes) > 0;
  }

  // ---- Invitations (by email address; used up at the first sign-in with that verified address)
  invitations(): InvitationRow[] {
    return this.db.prepare(`SELECT * FROM invitations ORDER BY added_at`).all() as InvitationRow[];
  }
  getInvitation(email: string): InvitationRow | undefined {
    return this.db.prepare(`SELECT * FROM invitations WHERE email = ?`).get(email) as InvitationRow | undefined;
  }
  addInvitation(email: string, name: string, by: string, place: Place = MEMBER) {
    this.db
      .prepare(`INSERT OR REPLACE INTO invitations (email, name, added_by, added_at, type, course, ends_at, plan) VALUES (?,?,?,?,?,?,?,?)`)
      .run(email, name, by, now(), place.type, place.course, place.ends_at, place.plan);
  }
  removeInvitation(email: string): boolean {
    return Number(this.db.prepare(`DELETE FROM invitations WHERE email = ?`).run(email).changes) > 0;
  }

  // ---- Membership requests
  private requestSelect = `SELECT r.*, u.email, u.email_verified, u.institution, u.department FROM requests r JOIN users u USING (iss, sub)`;
  /** The person's most recent request */
  lastRequestOf(id: Id): RequestRow | undefined {
    return this.db.prepare(`${this.requestSelect} WHERE r.iss = ? AND r.sub = ? ORDER BY r.id DESC LIMIT 1`).get(id.iss, id.sub) as
      | RequestRow
      | undefined;
  }
  addRequest(id: Id, name: string, message: string): number {
    return Number(
      this.db
        .prepare(`INSERT INTO requests (iss, sub, name, message, status, created_at) VALUES (?,?,?,?,'pending',?)`)
        .run(id.iss, id.sub, name, message, now()).lastInsertRowid,
    );
  }
  pendingRequests(): RequestRow[] {
    return this.db.prepare(`${this.requestSelect} WHERE r.status = 'pending' ORDER BY r.created_at`).all() as RequestRow[];
  }
  getRequest(id: number): RequestRow | undefined {
    return this.db.prepare(`${this.requestSelect} WHERE r.id = ?`).get(id) as RequestRow | undefined;
  }
  decideRequest(id: number, status: 'approved' | 'rejected', by: string) {
    this.db.prepare(`UPDATE requests SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'`).run(status, by, now(), id);
  }
  /** A pending request is settled when the person becomes a member another way (an invitation, or added directly) */
  settleRequestsOf(id: Id, by: string) {
    this.db
      .prepare(`UPDATE requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE iss = ? AND sub = ? AND status = 'pending'`)
      .run(by, now(), id.iss, id.sub);
  }

  // ---- Sessions
  insertSession(s: SessionRow) {
    this.db
      .prepare(`INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(s.id, s.iss, s.sub, s.email, s.email_verified, s.has_mfa, s.auth_at, s.step_up_at, s.id_token, s.refresh_token, s.checked_at, s.created_at, s.last_seen);
  }
  getSession(id: string): SessionRow | undefined {
    return this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
  }
  touchSession(id: string) {
    this.db.prepare(`UPDATE sessions SET last_seen = ? WHERE id = ?`).run(now(), id);
  }
  /** A sensitive action: renews the window for the next ones */
  touchStepUp(id: string) {
    this.db.prepare(`UPDATE sessions SET step_up_at = ? WHERE id = ?`).run(now(), id);
  }
  /** After a session check: the provider's new refresh token */
  checkedSession(id: string, refreshToken: string) {
    this.db.prepare(`UPDATE sessions SET refresh_token = ?, checked_at = ? WHERE id = ?`).run(refreshToken, now(), id);
  }
  deleteSession(id: string) {
    this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
  }
  /** Deletes the sessions of a person; returns their refresh tokens (to revoke them at the provider) */
  deleteSessionsOf(id: Id): string[] {
    const rows = this.db.prepare(`DELETE FROM sessions WHERE iss = ? AND sub = ? RETURNING refresh_token`).all(id.iss, id.sub) as { refresh_token: string }[];
    return rows.map((r) => r.refresh_token).filter(Boolean);
  }
  /** Deletes what has expired: sessions, logins in progress, API keys, and usage counts of more than 90 days ago */
  purge(idle: number, max: number) {
    const t = now();
    this.db.prepare(`DELETE FROM sessions WHERE last_seen < ? OR created_at < ?`).run(t - idle, t - max);
    this.db.prepare(`DELETE FROM logins WHERE created_at < ?`).run(t - 900);
    this.db.prepare(`DELETE FROM api_keys WHERE expires_at < ?`).run(t);
    this.db.prepare(`DELETE FROM api_usage WHERE day < ?`).run(dayOf(t - 90 * 86400));
  }

  // ---- API keys (for scripts): only a hash is stored
  addApiKey(key: Omit<ApiKeyRow, 'created_at' | 'last_used'>, hash: string) {
    this.db
      .prepare(`INSERT INTO api_keys (id, hash, iss, sub, name, hint, services, has_mfa, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(key.id, hash, key.iss, key.sub, key.name, key.hint, key.services, key.has_mfa, now(), key.expires_at);
  }
  /** A key that has not expired */
  apiKeyByHash(hash: string): ApiKeyRow | undefined {
    return this.db.prepare(`SELECT * FROM api_keys WHERE hash = ? AND expires_at > ?`).get(hash, now()) as ApiKeyRow | undefined;
  }
  apiKeysOf(id: Id): ApiKeyRow[] {
    return this.db.prepare(`SELECT * FROM api_keys WHERE iss = ? AND sub = ? AND expires_at > ? ORDER BY created_at DESC, id`).all(id.iss, id.sub, now()) as ApiKeyRow[];
  }
  touchApiKey(id: string) {
    this.db.prepare(`UPDATE api_keys SET last_used = ? WHERE id = ?`).run(now(), id);
  }
  /** Only the person's own key; returns its name */
  removeApiKey(owner: Id, id: string): string | undefined {
    const row = this.db.prepare(`DELETE FROM api_keys WHERE id = ? AND iss = ? AND sub = ? RETURNING name`).get(id, owner.iss, owner.sub) as { name: string } | undefined;
    return row?.name;
  }

  // ---- Usage of the API: how many requests, never what was in them
  countRequest(id: Id, service: string, day: string, refused: boolean) {
    this.db
      .prepare(
        `INSERT INTO api_usage (iss, sub, service, day, requests, refused) VALUES (?,?,?,?,?,?)
         ON CONFLICT (iss, sub, service, day) DO UPDATE SET requests = requests + excluded.requests, refused = refused + excluded.refused`,
      )
      .run(id.iss, id.sub, service, day, refused ? 0 : 1, refused ? 1 : 0);
  }
  usageOn(id: Id, day: string): UsageRow[] {
    return this.db.prepare(`SELECT service, requests, refused FROM api_usage WHERE iss = ? AND sub = ? AND day = ?`).all(id.iss, id.sub, day) as UsageRow[];
  }
  /** Totals per service since a day */
  usageSince(id: Id, day: string): UsageRow[] {
    return this.db
      .prepare(`SELECT service, SUM(requests) AS requests, SUM(refused) AS refused FROM api_usage WHERE iss = ? AND sub = ? AND day >= ? GROUP BY service ORDER BY service`)
      .all(id.iss, id.sub, day) as UsageRow[];
  }

  // ---- Logins in progress (state, nonce and PKCE verifier, for 15 minutes)
  insertLogin(l: LoginRow) {
    this.db
      .prepare(`INSERT INTO logins (state, nonce, verifier, rd, step_up, created_at, stage, first) VALUES (?,?,?,?,?,?,?,?)`)
      .run(l.state, l.nonce, l.verifier, l.rd, l.step_up, l.created_at, l.stage, l.first);
  }
  takeLogin(state: string): LoginRow | undefined {
    const row = this.db.prepare(`SELECT * FROM logins WHERE state = ?`).get(state) as LoginRow | undefined;
    this.db.prepare(`DELETE FROM logins WHERE state = ?`).run(state);
    if (row && row.created_at < now() - 900) return undefined;
    return row;
  }

  // ---- The log (who added or removed whom)
  log(actor: string, action: string, subject: string) {
    this.db.prepare(`INSERT INTO log (at, actor, action, subject) VALUES (?,?,?,?)`).run(now(), actor, action, subject);
  }
  /** The log, newest first, one page at a time */
  logPage(page = 1): Page<LogRow> {
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM log`).get() as { n: number }).n);
    return this.page(total, page, (offset) =>
      this.db.prepare(`SELECT at, actor, action, subject FROM log ORDER BY id DESC LIMIT ? OFFSET ?`).all(PAGE_SIZE, offset) as LogRow[],
    );
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined)?.value;
  }
  setMeta(key: string, value: string) {
    this.db.prepare(`INSERT OR REPLACE INTO meta VALUES (?,?)`).run(key, value);
  }

  /** A consistent copy of the database in dir (portal-YYYY-MM-DD.db), without sessions and logins in
   *  progress (they hold tokens and are useless after a restore); keeps the newest `keep` copies. */
  backup(dir: string, keep = 7, date = new Date()): string | null {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `portal-${date.toISOString().slice(0, 10)}.db`);
    if (existsSync(file)) return null;
    const tmp = `${file}.tmp`;
    rmSync(tmp, { force: true });
    this.db.prepare('VACUUM INTO ?').run(tmp);
    const copy = new DatabaseSync(tmp);
    copy.exec('DELETE FROM sessions; DELETE FROM logins; VACUUM;');
    copy.close();
    renameSync(tmp, file); // only a complete copy gets the final name
    const copies = readdirSync(dir).filter((f) => /^portal-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
    for (const old of copies.slice(0, Math.max(0, copies.length - keep))) rmSync(join(dir, old));
    return file;
  }
}
