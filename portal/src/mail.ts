// Email (optional, with SMTP settings in .env): notifications to the lab admins about membership requests
// (at most one per hour, and a daily reminder while requests are pending), invitations, a welcome to new members,
// and to all admins when an admin is added or removed.
import nodemailer from 'nodemailer';
import type { Config } from './config.js';
import type { Db, Place } from './db.js';

const HOUR = 3600;

/** For whom and until when, e.g. "as a student (Content analysis), until 2027-06-30" */
function placeIn(place: Place): string {
  if (place.type === 'member') return 'as a lab member';
  return `as a student${place.course ? ` (${place.course})` : ''}${place.ends_at ? `, until ${new Date(place.ends_at * 1000).toLocaleDateString('sv')}` : ''}`;
}

export class Mail {
  private transport: ReturnType<typeof nodemailer.createTransport> | null;

  /** adminEmails: the addresses of the admins who get the request emails (known once they signed in) */
  constructor(private cfg: Config, private db: Db, private adminEmails: () => string[]) {
    this.transport = cfg.smtp
      ? nodemailer.createTransport({
          host: cfg.smtp.host,
          port: cfg.smtp.port,
          secure: cfg.smtp.security === 'tls',
          requireTLS: cfg.smtp.security === 'starttls',
          ignoreTLS: cfg.smtp.security === 'none',
          auth: cfg.smtp.user ? { user: cfg.smtp.user, pass: cfg.smtp.password } : undefined,
        })
      : null;
  }

  get enabled() {
    return !!this.transport || this.cfg.devMode;
  }

  private async send(to: string[], subject: string, text: string) {
    if (!this.transport && this.cfg.devMode) {
      console.log(`\n---- Email (development mode: not sent) to ${to.join(', ') || '(no admin address known yet)'}\n${subject}\n\n${text}----\n`);
      return;
    }
    if (!this.transport || !to.length) return;
    try {
      await this.transport.sendMail({ from: this.cfg.smtp!.from, to, subject, text });
    } catch (error) {
      console.error(`Email "${subject}" not sent: ${(error as Error).message}`);
    }
  }

  private summary(): string {
    const pending = this.db.pendingRequests();
    const lines = pending.map((r) => `- ${r.name} <${r.email}>${r.message ? `: ${r.message.slice(0, 200).replace(/\s+/g, ' ')}` : ''}`);
    return `${pending.length} pending membership request(s) for the ${this.cfg.labName}:\n\n${lines.join('\n')}\n\nApprove or reject them on the admin page: ${this.cfg.portalUrl}/admin\n`;
  }

  /** A new request: notify now, unless a notification went out in the last hour (then it follows later). */
  async requestReceived() {
    const last = Number(this.db.getMeta('notified_at') ?? 0);
    if (Date.now() / 1000 - last < HOUR) {
      this.db.setMeta('notify_due', '1');
      return;
    }
    await this.notifyAdmins();
  }

  private async notifyAdmins() {
    this.db.setMeta('notified_at', String(Math.floor(Date.now() / 1000)));
    this.db.setMeta('notify_due', '0');
    if (!this.db.pendingRequests().length) return;
    const to = this.adminEmails();
    if (!to.length) console.error('No email to the admins: none of them has signed in yet, so their addresses are unknown');
    await this.send(to, `Lab membership requests`, this.summary());
  }

  /** Runs every minute: the delayed notification, and the daily reminder. */
  async tick(now = new Date()) {
    const last = Number(this.db.getMeta('notified_at') ?? 0);
    if (this.db.getMeta('notify_due') === '1' && now.getTime() / 1000 - last >= HOUR) await this.notifyAdmins();
    const today = now.toLocaleDateString('sv'); // local date, YYYY-MM-DD
    const hhmm = now.toTimeString().slice(0, 5);
    if (hhmm >= this.cfg.reminderTime && this.db.getMeta('reminded_on') !== today) {
      this.db.setMeta('reminded_on', today);
      if (this.db.pendingRequests().length) await this.notifyAdmins();
    }
  }

  async invitation(email: string, name: string, place: Place) {
    await this.send(
      [email],
      `Invitation to the ${this.cfg.labName}`,
      `Hello ${name},\n\nYou're invited to use the services of the ${this.cfg.labName}, ${placeIn(place)}. Sign in on ${this.cfg.portalUrl} ` +
        `with this email address (${email}); if you have no account yet, create one there with this address. ` +
        `Your access starts at your first sign-in, once the address is verified.\n`,
    );
  }

  /** An admin was added or removed: every admin hears of it (so a taken-over account can't quietly add one) */
  async adminChanged(allAdmins: string[], text: string) {
    await this.send(allAdmins, `Lab admins changed`, `${text}\n\nThe admins of the ${this.cfg.labName}: ${this.cfg.portalUrl}/admin/admins\n`);
  }

  async adminInvitation(email: string) {
    await this.send(
      [email],
      `Invitation to be an admin of the ${this.cfg.labName}`,
      `Hello,\n\nYou're invited to be an admin of the ${this.cfg.labName}: you'll approve membership requests and invite ` +
        `people. Sign in on ${this.cfg.portalUrl} with this email address (${email}); if you have no account yet, create ` +
        `one there with this address. You're an admin from your first sign-in, once the address is verified.\n`,
    );
  }

  async welcome(email: string, name: string, place: Place) {
    await this.send(
      [email],
      `Welcome to the ${this.cfg.labName}`,
      `Hello ${name},\n\nYou can now use the services of the ${this.cfg.labName}, ${placeIn(place)}. The services are listed on ${this.cfg.portalUrl}\n` +
        `\nWe recommend two-factor sign-in, to protect your account. Setting it up takes a minute: ${this.cfg.portalUrl}/two-factor\n`,
    );
  }
}
