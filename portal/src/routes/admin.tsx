/** @jsxImportSource hono/jsx */
// The admin page: who is in the lab, as what, and until when; the admins; the log.
import { Hono, type Context } from 'hono';
import { MAX_INVITEES, parseInviteeList } from '../batch.js';
import { EMAIL, idOf, now, type Portal } from '../context.js';
import { MEMBER, dayOf, type Place, type SessionRow } from '../db.js';
import { Message } from '../views/layout.js';
import * as V from '../views/admin.js';

/** The end of a day (YYYY-MM-DD, in the server's time zone), or undefined when it is not a day in the future */
export function endOfDay(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  const end = Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime() / 1000);
  return dayOf(end) === value && end > now() ? end : undefined;
}

export function adminRoutes(portal: Portal) {
  const { cfg, db, settings, mail, url, loginUrl, session, revoke, isAdmin, adminName, recentLogin, verified, view, allAdminEmails } = portal;
  const app = new Hono();

  async function admin(c: Context): Promise<SessionRow | Response> {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(url('/admin'), 'mfa'), 302);
    if (!isAdmin(s)) return c.html(<Message ctx={view(s)} title="No access"><p>The admin page is only for lab admins.</p></Message>, 403);
    return s;
  }
  /** An admin change: needs a recent login with a second factor (else: sign in again, then back to the tab) */
  async function adminChange(c: Context, back: string): Promise<SessionRow | Response> {
    const s = await admin(c);
    if (s instanceof Response) return s;
    if (!recentLogin(s, true)) return c.redirect(loginUrl(url(back), 'mfa'), 302);
    db.touchStepUp(s.id);
    return s;
  }
  /** After a change: back to its tab, with a note */
  const done = (c: Context, tab: string, note?: V.AdminNote, email = '') =>
    c.redirect(`${tab}${note ? `?note=${note}${email ? `&email=${encodeURIComponent(email)}` : ''}` : ''}`, 302);

  /** The place in the lab from a form: a lab member, or a student with a course and an end date. 'no-end': a student without a (future) end date */
  function placeFrom(body: Record<string, unknown>, plan: string | null = null): Place | 'no-end' {
    if (body.type !== 'student') return { ...MEMBER, plan };
    const ends_at = endOfDay(String(body.ends ?? ''));
    if (!ends_at) return 'no-end';
    return { type: 'student', course: String(body.course ?? '').trim().replace(/\s+/g, ' ').slice(0, 100) || null, ends_at, plan };
  }

  /** The summary of a batch invitation, from the redirect after it */
  const batchResult = (c: Context): V.BatchResult | undefined => {
    if (c.req.query('note') !== 'batch') return undefined;
    const [invited, added, updated, already, invalid] = (c.req.query('counts') ?? '').split(',').map((n) => Number(n) || 0);
    const lines = (c.req.query('invalid') ?? '').split('\n').filter(Boolean);
    return { invited, added, updated, already, invalid, invalidLines: lines };
  };

  /** What every admin tab shows */
  const frame = (c: Context, s: SessionRow, tab: V.AdminTab, back: string): V.AdminFrame => {
    const note = c.req.query('note') as V.AdminNote;
    return {
      ctx: view(s),
      tab,
      pendingRequests: db.pendingRequests().length,
      mailEnabled: mail.enabled,
      recent: recentLogin(s, true),
      stepUpUrl: loginUrl(url(back), 'mfa'),
      note: V.ADMIN_NOTES.includes(note) ? note : undefined,
      noteEmail: c.req.query('email'),
      batch: batchResult(c),
    };
  };
  const pageOf = (c: Context) => Number(c.req.query('page')) || 1;

  app.get('/admin', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminRequests frame={frame(c, s, 'requests', '/admin')} requests={db.pendingRequests()} />);
  });
  app.get('/admin/invite', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminInvite frame={frame(c, s, 'invite', '/admin/invite')} invitations={db.invitations()} courses={db.courses()} />);
  });
  app.get('/admin/members', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    const q = (c.req.query('q') ?? '').trim().slice(0, 200);
    const type = c.req.query('type');
    const only = type === 'student' || type === 'member' ? type : undefined;
    return c.html(
      <V.AdminMembers
        frame={frame(c, s, 'members', '/admin/members')}
        members={db.members(q, pageOf(c), only)}
        q={q}
        type={only}
        isAdmin={(m) => db.isAdmin(m)}
        planName={(m) => settings.planOf(m.type, m.plan).name}
      />,
    );
  });

  // One person: what they are in the lab, their plan, and how much they use
  const personUrl = (id: { iss: string; sub: string }) => `/admin/members/person?${new URLSearchParams({ iss: id.iss, sub: id.sub })}`;
  app.get('/admin/members/person', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    const member = db.member({ iss: c.req.query('iss') ?? '', sub: c.req.query('sub') ?? '' });
    if (!member) return c.redirect('/admin/members', 302);
    return c.html(
      <V.AdminPerson
        frame={frame(c, s, 'members', personUrl(member))}
        member={member}
        isAdmin={db.isAdmin(member)}
        plans={settings.plans}
        defaultPlan={settings.planOf(member.type)}
        keys={db.apiKeysOf(member).length}
        usage={db.usageSince(member, dayOf(now() - 29 * 86400))}
        courses={db.courses()}
      />,
    );
  });
  app.post('/admin/members/person', async (c) => {
    const s = await adminChange(c, '/admin/members');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const member = db.member(id);
    if (!member) return c.redirect('/admin/members', 302);
    const plan = settings.plans.some((p) => p.id === body.plan) ? String(body.plan) : null;
    // Admins are lab members: only their plan can change
    const place = placeFrom(db.isAdmin(id) ? {} : body, plan);
    if (place === 'no-end') return c.redirect(`${personUrl(id)}&note=no-end`, 302);
    db.transaction(() => {
      db.addMember(id, adminName(s), place);
      db.log(adminName(s), `changed to ${V.placeText(place)}`, member.email);
    });
    return c.redirect(`${personUrl(id)}&note=saved`, 302);
  });
  app.get('/admin/admins', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminAdmins frame={frame(c, s, 'admins', '/admin/admins')} admins={db.admins()} invitations={db.adminInvitations()} />);
  });
  app.get('/admin/log', async (c) => {
    const s = await admin(c);
    if (s instanceof Response) return s;
    return c.html(<V.AdminLog frame={frame(c, s, 'log', '/admin/log')} log={db.logPage(pageOf(c))} />);
  });

  app.post('/admin/requests/:id/:decision', async (c) => {
    const s = await adminChange(c, '/admin');
    if (s instanceof Response) return s;
    const request = db.getRequest(Number(c.req.param('id')));
    const decision = c.req.param('decision');
    if (!request || request.status !== 'pending' || !['approve', 'reject'].includes(decision)) return done(c, '/admin');
    // The address changed since the request, and the new one isn't verified: it may be someone else's
    if (decision === 'approve' && !verified(request)) return done(c, '/admin', 'not-verified', request.email);
    const place = decision === 'approve' ? placeFrom(await c.req.parseBody()) : MEMBER;
    if (place === 'no-end') return done(c, '/admin', 'no-end');
    const by = adminName(s);
    if (decision === 'approve') {
      db.transaction(() => {
        db.addMember(idOf(request), by, place);
        db.decideRequest(request.id, 'approved', by);
        db.log(by, `approved as ${V.placeText(place)}`, request.email);
      });
      await mail.welcome(request.email, request.name, place);
    } else {
      db.decideRequest(request.id, 'rejected', by);
      db.log(by, 'rejected', request.email);
    }
    return done(c, '/admin');
  });

  type Invited = 'invited' | 'added' | 'updated' | 'already-member';
  /** Invites one person by email address: someone who already signed in with that verified address joins now;
   *  otherwise the invitation waits for their first sign-in. A student who is invited again gets the new course and
   *  end date; a lab member stays a lab member. Emails only when sendEmail. */
  async function invite(email: string, name: string, place: Place, by: string, sendEmail: boolean): Promise<Invited> {
    const known = db.memberByVerifiedEmail(email);
    if (known && (known.type === 'member' || db.isAdmin(known))) return 'already-member';
    if (known) {
      const active = db.isMember(known);
      db.transaction(() => {
        db.addMember(idOf(known), by, { ...place, plan: known.plan });
        db.settleRequestsOf(idOf(known), by);
        db.log(by, `changed to ${V.placeText(place)}`, email);
      });
      if (sendEmail && !active) await mail.welcome(email, known.name ?? name, place);
      return 'updated';
    }
    const user = db.userByVerifiedEmail(email);
    if (user) {
      db.transaction(() => {
        db.addMember(idOf(user), by, place);
        db.setUserName(idOf(user), name);
        db.settleRequestsOf(idOf(user), by);
        db.log(by, `added as ${V.placeText(place)}`, email);
      });
      if (sendEmail) await mail.welcome(email, name, place);
      return 'added';
    }
    db.addInvitation(email, name, by, place);
    db.log(by, `invited as ${V.placeText(place)}`, email);
    if (sendEmail) await mail.invitation(email, name, place);
    return 'invited';
  }

  app.post('/admin/invitations', async (c) => {
    const s = await adminChange(c, '/admin/invite');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const email = String(body.email ?? '').trim().toLowerCase();
    const name = String(body.name ?? '').trim().slice(0, 200);
    if (!EMAIL.test(email) || !name) return done(c, '/admin/invite', 'invalid');
    const place = placeFrom(body);
    if (place === 'no-end') return done(c, '/admin/invite', 'no-end');
    return done(c, '/admin/invite', await invite(email, name, place, adminName(s), true), email);
  });

  // Many at once: a pasted list, one per line ("email" or "email, name"); emails to them only when asked
  app.post('/admin/invitations/batch', async (c) => {
    const s = await adminChange(c, '/admin/invite');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const { invitees, invalid } = parseInviteeList(String(body.list ?? ''));
    if (invitees.length > MAX_INVITEES) return done(c, '/admin/invite', 'invalid');
    const place = placeFrom(body);
    if (place === 'no-end') return done(c, '/admin/invite', 'no-end');
    const sendEmail = body.send_email === 'on';
    const by = adminName(s);
    const counts = { invited: 0, added: 0, updated: 0, 'already-member': 0 };
    for (const p of invitees) counts[await invite(p.email, p.name, place, by, sendEmail)]++;
    const q = new URLSearchParams({
      note: 'batch',
      counts: [counts.invited, counts.added, counts.updated, counts['already-member'], invalid.length].join(','),
      invalid: invalid.slice(0, 10).join('\n'),
    });
    return c.redirect(`/admin/invite?${q}`, 302);
  });

  app.post('/admin/invitations/remove', async (c) => {
    const s = await adminChange(c, '/admin/invite');
    if (s instanceof Response) return s;
    const email = String((await c.req.parseBody()).email ?? '').trim().toLowerCase();
    if (db.removeInvitation(email)) db.log(adminName(s), 'withdrew invitation', email);
    return done(c, '/admin/invite');
  });

  app.post('/admin/members/remove', async (c) => {
    const s = await adminChange(c, '/admin/members');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const user = db.getUser(id);
    if (user && db.isAdmin(id)) return done(c, '/admin/members', 'is-admin', user.email);
    if (user && db.removeMember(id)) {
      revoke(db.deleteSessionsOf(id)); // takes effect immediately
      db.log(adminName(s), 'removed', user.email);
    }
    return done(c, '/admin/members');
  });

  // ---- The admins: by email address (at once, or an invitation until their first sign-in); every change is
  //      emailed to all admins, so a taken-over account can't quietly add one
  app.post('/admin/admins/invite', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const email = String((await c.req.parseBody()).email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return done(c, '/admin/admins');
    const by = adminName(s);
    const user = db.userByVerifiedEmail(email);
    if (user && db.isAdmin(idOf(user))) return done(c, '/admin/admins', 'already-admin', email);
    if (user) {
      db.transaction(() => {
        db.addAdmin(idOf(user), by);
        db.settleRequestsOf(idOf(user), by);
        db.log(by, 'made admin', email);
      });
      await mail.adminChanged(allAdminEmails(), `${by} made ${email} an admin of the ${cfg.labName}.`);
      return done(c, '/admin/admins', 'admin-added', email);
    }
    db.addAdminInvitation(email, by);
    db.log(by, 'invited as admin', email);
    await mail.adminInvitation(email);
    await mail.adminChanged(allAdminEmails(), `${by} invited ${email} as an admin of the ${cfg.labName} (an admin from their first sign-in).`);
    return done(c, '/admin/admins', 'admin-invited', email);
  });

  app.post('/admin/admins/invitations/remove', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const email = String((await c.req.parseBody()).email ?? '').trim().toLowerCase();
    if (db.removeAdminInvitation(email)) db.log(adminName(s), 'withdrew admin invitation', email);
    return done(c, '/admin/admins');
  });

  app.post('/admin/admins/remove', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const admins = db.admins();
    const target = admins.find((a) => a.iss === id.iss && a.sub === id.sub);
    if (!target) return done(c, '/admin/admins');
    if (admins.length === 1) return done(c, '/admin/admins', 'last-admin');
    if (target.notify && admins.filter((a) => a.notify).length === 1) return done(c, '/admin/admins', 'last-notify');
    const who = target.email ?? target.name ?? target.sub;
    const before = allAdminEmails();
    db.transaction(() => {
      db.removeAdmin(id);
      db.log(adminName(s), 'removed as admin', who);
    });
    await mail.adminChanged(before, `${adminName(s)} removed ${who} as an admin of the ${cfg.labName} (they stay a member).`);
    return done(c, '/admin/admins');
  });

  app.post('/admin/admins/notify', async (c) => {
    const s = await adminChange(c, '/admin/admins');
    if (s instanceof Response) return s;
    const body = await c.req.parseBody();
    const id = { iss: String(body.iss ?? ''), sub: String(body.sub ?? '') };
    const on = body.notify === '1';
    const admins = db.admins();
    const target = admins.find((a) => a.iss === id.iss && a.sub === id.sub);
    if (!target) return done(c, '/admin/admins');
    if (!on && target.notify && admins.filter((a) => a.notify).length === 1) return done(c, '/admin/admins', 'last-notify');
    db.setAdminNotify(id, on);
    db.log(adminName(s), on ? 'request emails on for' : 'request emails off for', target.email ?? target.sub);
    return done(c, '/admin/admins');
  });

  return app;
}
