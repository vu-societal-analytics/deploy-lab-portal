// The lab admins live in the database (the Admins tab). Two ways in besides that tab:
// - ADMIN_EMAIL: while there are no admins at all, the verified account with that address becomes admin (the
//   first admin of a new installation, and the way back in should the list ever be empty);
// - admins.yml (v0.1.1 and earlier): its admins are moved into the database once, at the first start.
import { existsSync, readFileSync } from 'node:fs';
import type { Db } from './db.js';
import { parseAdmins } from './settings.js';

/** Moves the admins of admins.yml into the database, once (when the database has none yet). Returns how many. */
export function migrateAdminsFile(db: Db, file: string, issuer: string): number {
  if (db.admins().length || !existsSync(file)) return 0;
  let admins;
  try {
    admins = parseAdmins(readFileSync(file, 'utf8'), file);
  } catch (error) {
    console.warn(`${file} not used: ${(error as Error).message}`);
    return 0;
  }
  db.transaction(() => {
    for (const a of admins) db.addAdmin({ iss: issuer, sub: a.sub }, 'admins.yml');
    db.log('admins.yml', 'moved the admins into the portal', admins.map((a) => a.name).join(', '));
  });
  return admins.length;
}

/** Without admins and without ADMIN_EMAIL nobody could ever manage the lab: refuse to start */
export function checkAdmins(db: Db, adminEmail: string) {
  if (!db.admins().length && !adminEmail)
    throw new Error('There are no lab admins yet: set ADMIN_EMAIL (the first admin: becomes admin at their first sign-in)');
}

/** ADMIN_EMAIL: the first admin, only while there are no admins at all */
export function isFirstAdmin(db: Db, adminEmail: string, email: string, emailVerified: boolean): boolean {
  return !!adminEmail && emailVerified && email === adminEmail && db.admins().length === 0;
}
