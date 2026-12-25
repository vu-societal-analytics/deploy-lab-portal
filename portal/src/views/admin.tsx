/** @jsxImportSource hono/jsx */
// The admin page: requests, invitations, people, admins and the log, in tabs.
import type { Child } from 'hono/jsx';
import type { AdminInvitationRow, AdminRow, InvitationRow, LogRow, MemberRow, Page, Place, RequestRow, UsageRow } from '../db.js';
import type { Plan } from '../settings.js';
import { Layout, count, date, day, type Ctx } from './layout.js';

export const ADMIN_NOTES = [
  'invited',
  'added',
  'updated',
  'already-member',
  'no-end',
  'not-verified',
  'saved',
  'invalid',
  'batch',
  'is-admin',
  'admin-added',
  'admin-invited',
  'already-admin',
  'last-admin',
  'last-notify',
] as const;
export type AdminNote = (typeof ADMIN_NOTES)[number];

/** The result of a batch invitation */
export type BatchResult = { invited: number; added: number; updated: number; already: number; invalid: number; invalidLines: string[] };

function noteText(note: AdminNote, email = ''): string {
  return {
    invited: `Invitation sent to ${email}: they join at their first sign-in with that address.`,
    added: `${email} had already signed in with that address, and has access now.`,
    updated: `${email} was in the lab as a student: changed to what you chose now.`,
    'already-member': `${email} is already a lab member.`,
    'no-end': 'Give an end date in the future: a student always has one.',
    'not-verified': `${email} is not verified, so it may be someone else's address. They can verify it in their account settings and sign in again.`,
    saved: 'Saved.',
    invalid: 'Give an email address and a name (a list: at most 1000 lines).',
    batch: '',
    'is-admin': `${email} is an admin: remove them as admin first (Admins).`,
    'admin-added': `${email} is now an admin. All admins got an email about it.`,
    'admin-invited': `Invitation sent to ${email}: they become an admin at their first sign-in with that address.`,
    'already-admin': `${email} is already an admin.`,
    'last-admin': 'The last admin can\'t be removed.',
    'last-notify': 'At least one admin gets the request emails, or requests would go unnoticed.',
  }[note];
}

export type AdminTab = 'requests' | 'invite' | 'members' | 'admins' | 'log';

/** What every admin tab shows: the tabs, whether changes are possible now, and the note of the last change */
export type AdminFrame = {
  ctx: Ctx;
  tab: AdminTab;
  pendingRequests: number;
  mailEnabled: boolean;
  /** A recent login with a second factor: changes are possible */
  recent: boolean;
  stepUpUrl: string;
  note?: AdminNote;
  noteEmail?: string;
  batch?: BatchResult;
};

const TABS: [AdminTab, string, string][] = [
  ['requests', 'Requests', '/admin'],
  ['invite', 'Invite', '/admin/invite'],
  ['members', 'People', '/admin/members'],
  ['admins', 'Admins', '/admin/admins'],
  ['log', 'Log', '/admin/log'],
];

function AdminLayout(props: AdminFrame & { children: Child }) {
  return (
    <Layout ctx={props.ctx} title="Admin">
      <h1>Lab admin</h1>
      <nav class="tabs">
        {TABS.map(([tab, label, href]) => (
          <a href={href} class={tab === props.tab ? 'active' : undefined} aria-current={tab === props.tab ? 'page' : undefined}>
            {label}
            {tab === 'requests' && props.pendingRequests > 0 && <span class="count">{props.pendingRequests}</span>}
          </a>
        ))}
      </nav>
      {!props.recent && (
        <div class="banner">
          Changes need a recent login with a second factor. <a href={props.stepUpUrl}>Sign in again</a> first.
        </div>
      )}
      {props.note && props.note !== 'batch' && <div class="note">{noteText(props.note, props.noteEmail)}</div>}
      {props.batch && (
        <div class="note">
          Invited: {props.batch.invited} (they join at their first sign-in). Joined at once (they had already signed in):{' '}
          {props.batch.added}. Students changed to this course and end date: {props.batch.updated}. Already lab members:{' '}
          {props.batch.already}. Lines that are not an email address: {props.batch.invalid}
          {props.batch.invalidLines.length > 0 && (
            <ul>
              {props.batch.invalidLines.map((l) => (
                <li>
                  <code>{l}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!props.mailEnabled && <p class="muted">Email is not set up: new requests only show here, and invitations are not sent.</p>}
      {props.children}
    </Layout>
  );
}

/** Previous and next page; base is the address without the page (it may have a search) */
function Pager(props: { page: Page<unknown>; base: string }) {
  if (props.page.pages <= 1) return <></>;
  const url = (p: number) => `${props.base}${props.base.includes('?') ? '&' : '?'}page=${p}`;
  return (
    <nav class="pager">
      {props.page.page > 1 ? <a href={url(props.page.page - 1)}>← Previous</a> : <span />}
      <span class="muted">
        Page {props.page.page} of {props.page.pages} ({props.page.total})
      </span>
      {props.page.page < props.page.pages ? <a href={url(props.page.page + 1)}>Next →</a> : <span />}
    </nav>
  );
}

/** What someone is in the lab, for the log and the lists: "lab member", "student (Course), until 2027-06-30" */
export function placeText(p: Place): string {
  if (p.type === 'member') return 'lab member';
  return `student${p.course ? ` (${p.course})` : ''}${p.ends_at ? `, until ${day(p.ends_at)}` : ''}`;
}

/** Lab member or student, and for students the course and the end date. Without JavaScript, so always visible */
function PlaceFields(props: { value?: Place; courses: string[] }) {
  const student = props.value?.type === 'student';
  return (
    <>
      <fieldset class="types">
        <legend>As</legend>
        <label class="check">
          <input type="radio" name="type" value="member" checked={!student} /> Lab member
        </label>
        <label class="check">
          <input type="radio" name="type" value="student" checked={student} /> Student
        </label>
      </fieldset>
      <div class="inline">
        <label>
          Course (for students)
          <input name="course" maxlength={100} list="courses" value={props.value?.course ?? ''} />
          <datalist id="courses">
            {props.courses.map((c) => (
              <option value={c} />
            ))}
          </datalist>
        </label>
        <label>
          Access until (for students)
          <input name="ends" type="date" value={props.value?.ends_at ? day(props.value.ends_at) : ''} />
        </label>
      </div>
    </>
  );
}

/** Institution and department, when given */
const affiliation = (u: { institution: string | null; department: string | null }) => [u.department, u.institution].filter(Boolean).join(', ');

export function AdminRequests(props: { frame: AdminFrame; requests: RequestRow[] }) {
  const off = !props.frame.recent;
  return (
    <AdminLayout {...props.frame}>
      {props.requests.length === 0 && <p class="muted">No pending requests.</p>}
      <table>
        {props.requests.map((r) => (
          <tr>
            <td>
              <strong>{r.name}</strong>
              <br />
              {r.email}
              {!r.email_verified && <strong> (not verified: changed since the request)</strong>}
              {affiliation(r) && (
                <>
                  <br />
                  {affiliation(r)}
                </>
              )}
              <br />
              <span class="muted">{date(r.created_at)}</span>
            </td>
            <td class="message">{r.message}</td>
            <td class="actions">
              <form method="post" action={`/admin/requests/${r.id}/approve`}>
                <button disabled={off}>Approve as lab member</button>
              </form>
              <form method="post" action={`/admin/requests/${r.id}/reject`}>
                <button class="secondary" disabled={off}>
                  Reject
                </button>
              </form>
              <details class="batch">
                <summary>Approve as student</summary>
                <form method="post" action={`/admin/requests/${r.id}/approve`} class="stack">
                  <input type="hidden" name="type" value="student" />
                  <label>
                    Course
                    <input name="course" maxlength={100} />
                  </label>
                  <label>
                    Access until
                    <input name="ends" type="date" required />
                  </label>
                  <button disabled={off}>Approve as student</button>
                </form>
              </details>
            </td>
          </tr>
        ))}
      </table>
    </AdminLayout>
  );
}

export function AdminInvite(props: { frame: AdminFrame; invitations: InvitationRow[]; courses: string[] }) {
  const off = !props.frame.recent;
  return (
    <AdminLayout {...props.frame}>
      <p class="muted">
        Someone who signs in with this address (verified) joins the lab. They get an email; if they have no account yet, they
        create one with this address. Students can use the services for students, until their end date.
      </p>
      <form method="post" action="/admin/invitations" class="stack panel">
        <div class="inline">
          <input name="email" type="email" placeholder="Email address" required />
          <input name="name" placeholder="Name" required maxlength={200} />
        </div>
        <PlaceFields courses={props.courses} />
        <button disabled={off}>Invite</button>
      </form>
      <details class="batch">
        <summary>Invite several people at once</summary>
        <form method="post" action="/admin/invitations/batch" class="stack">
          <label>
            One per line: an email address, optionally followed by a comma and a name
            <textarea name="list" rows={6} placeholder={'jane@example.org, Jane Doe\njohn@example.org'}></textarea>
          </label>
          <PlaceFields courses={props.courses} />
          <label class="check">
            <input type="checkbox" name="send_email" /> Send each of them an email (an invitation, or a welcome for those who
            join at once)
          </label>
          <button disabled={off}>Invite</button>
        </form>
      </details>
      <h2>Not signed in yet</h2>
      {props.invitations.length === 0 && <p class="muted">No open invitations.</p>}
      <table>
        {props.invitations.map((i) => (
          <tr>
            <td>
              <strong>{i.name}</strong>
              <br />
              {i.email}
            </td>
            <td class="muted">
              {placeText(i)}
              <br />
              Invited by {i.added_by}, {date(i.added_at)}
            </td>
            <td class="actions">
              <form method="post" action="/admin/invitations/remove">
                <input type="hidden" name="email" value={i.email} />
                <button class="secondary" disabled={off}>
                  Withdraw
                </button>
              </form>
            </td>
          </tr>
        ))}
      </table>
    </AdminLayout>
  );
}

const personHref = (m: { iss: string; sub: string }) => `/admin/members/person?${new URLSearchParams({ iss: m.iss, sub: m.sub })}`;
const ended = (m: Place) => m.ends_at !== null && m.ends_at * 1000 <= Date.now();

export function AdminMembers(props: {
  frame: AdminFrame;
  members: Page<MemberRow>;
  q: string;
  type?: 'member' | 'student';
  isAdmin: (m: MemberRow) => boolean;
  planName: (m: MemberRow) => string;
}) {
  const address = (type?: string) => `/admin/members?${new URLSearchParams({ ...(props.q && { q: props.q }), ...(type && { type }) })}`;
  return (
    <AdminLayout {...props.frame}>
      <form method="get" action="/admin/members" class="inline search">
        <input name="q" type="search" value={props.q} placeholder="Search by name, email address, institution, department or course" />
        {props.type && <input type="hidden" name="type" value={props.type} />}
        <button class="secondary">Search</button>
      </form>
      <nav class="filter">
        {([[undefined, 'Everyone'], ['member', 'Lab members'], ['student', 'Students']] as const).map(([type, label]) => (
          <a href={address(type)} aria-current={props.type === type ? 'true' : undefined}>
            {label}
          </a>
        ))}
      </nav>
      {props.members.total === 0 && <p class="muted">Nobody found.</p>}
      <table>
        {props.members.rows.map((m) => (
          <tr>
            <td>
              <strong>
                <a href={personHref(m)}>{m.name ?? m.email}</a>
              </strong>
              {props.isAdmin(m) && <span class="tag">admin</span>}
              {m.type === 'student' && <span class="tag">student</span>}
              {ended(m) && <span class="tag">ended</span>}
              {m.name && (
                <>
                  <br />
                  {m.email}
                </>
              )}
              {affiliation(m) && (
                <>
                  <br />
                  {affiliation(m)}
                </>
              )}
            </td>
            <td class="muted">
              {m.type === 'student' && (
                <>
                  {[m.course, m.ends_at && `until ${day(m.ends_at)}`].filter(Boolean).join(', ')}
                  <br />
                </>
              )}
              {m.plan && (
                <>
                  Plan: {props.planName(m)}
                  <br />
                </>
              )}
              Last sign-in {date(m.last_login)}
            </td>
            <td class="actions">
              <a class="button secondary small" href={personHref(m)}>
                Change
              </a>
            </td>
          </tr>
        ))}
      </table>
      <Pager page={props.members} base={address(props.type)} />
    </AdminLayout>
  );
}

/** One person: what they are in the lab, their plan for the API, and how much they used it */
export function AdminPerson(props: {
  frame: AdminFrame;
  member: MemberRow;
  isAdmin: boolean;
  plans: Plan[];
  /** What they get without a plan of their own */
  defaultPlan: Plan;
  keys: number;
  /** The last 30 days */
  usage: UsageRow[];
  courses: string[];
}) {
  const { member: m, plans } = props;
  const off = !props.frame.recent;
  const limits = (p: Plan) => `${count(p.perMinute)} per minute, ${count(p.perDay)} per day`;
  return (
    <AdminLayout {...props.frame}>
      <p>
        <a href="/admin/members">← People</a>
      </p>
      <h2>{m.name ?? m.email}</h2>
      <dl class="facts">
        <dt>Email address</dt>
        <dd>{m.email}</dd>
        <dt>Now</dt>
        <dd>
          {props.isAdmin ? 'lab admin' : placeText(m)}
          {ended(m) && ' (ended)'}
        </dd>
        {affiliation(m) && (
          <>
            <dt>Affiliation</dt>
            <dd>{affiliation(m)}</dd>
          </>
        )}
        <dt>Added</dt>
        <dd>
          by {m.added_by}, {date(m.added_at)}
        </dd>
        <dt>Last sign-in</dt>
        <dd>{date(m.last_login)}</dd>
      </dl>
      <form method="post" action="/admin/members/person" class="stack panel">
        <input type="hidden" name="iss" value={m.iss} />
        <input type="hidden" name="sub" value={m.sub} />
        {props.isAdmin ? <p class="muted">An admin is always a lab member.</p> : <PlaceFields value={m} courses={props.courses} />}
        <label>
          Plan for API keys
          <select name="plan">
            <option value="" selected={!plans.some((p) => p.id === m.plan)}>
              Default ({props.defaultPlan.name}: {limits(props.defaultPlan)})
            </option>
            {plans.map((p) => (
              <option value={p.id} selected={p.id === m.plan}>
                {p.name}: {limits(p)}
              </option>
            ))}
          </select>
        </label>
        <button disabled={off}>Save</button>
      </form>
      <h2>API, last 30 days</h2>
      <p class="muted">
        {props.keys === 1 ? '1 key' : `${props.keys} keys`}
        {props.usage.length === 0 && ', no requests'}
      </p>
      {props.usage.length > 0 && (
        <table>
          <tr>
            <th>Service</th>
            <th>Requests</th>
            <th>Refused (over the limit)</th>
          </tr>
          {props.usage.map((u) => (
            <tr>
              <td>{u.service}</td>
              <td>{count(u.requests)}</td>
              <td>{count(u.refused)}</td>
            </tr>
          ))}
        </table>
      )}
      {!props.isAdmin && (
        <>
          <h2>Remove from the lab</h2>
          <p class="muted">Ends their access, their sessions and their API keys at once.</p>
          <form method="post" action="/admin/members/remove">
            <input type="hidden" name="iss" value={m.iss} />
            <input type="hidden" name="sub" value={m.sub} />
            <button class="secondary" disabled={off}>
              Remove
            </button>
          </form>
        </>
      )}
    </AdminLayout>
  );
}

export function AdminAdmins(props: { frame: AdminFrame; admins: AdminRow[]; invitations: AdminInvitationRow[] }) {
  const off = !props.frame.recent;
  /** Only one admin gets the request emails: theirs can't be turned off */
  const onlyNotified = props.admins.filter((a) => a.notify).length === 1;
  return (
    <AdminLayout {...props.frame}>
      <p class="muted">
        Admins approve membership requests, invite and remove members, and manage the admins. Every change to the admins is
        emailed to all admins. "Request emails": who gets an email about new membership requests (at least one admin).
      </p>
      <table>
        {props.admins.map((a) => (
          <tr>
            <td>
              <strong>{a.name ?? a.email ?? a.sub}</strong>
              {a.name && a.email && (
                <>
                  <br />
                  {a.email}
                </>
              )}
              {!a.email && (
                <>
                  <br />
                  <span class="muted">not signed in yet</span>
                </>
              )}
            </td>
            <td class="muted">
              Added by {a.added_by}, {date(a.added_at)}
            </td>
            <td class="actions">
              <form method="post" action="/admin/admins/notify" class="switch-row">
                <input type="hidden" name="iss" value={a.iss} />
                <input type="hidden" name="sub" value={a.sub} />
                <input type="hidden" name="notify" value={a.notify ? '0' : '1'} />
                <button class="switch" role="switch" aria-checked={a.notify ? 'true' : 'false'} disabled={off || (!!a.notify && onlyNotified)}
                  aria-label={`Request emails for ${a.name ?? a.email ?? a.sub}`}>
                  <span class="knob" />
                </button>
                <span>
                  Request emails
                  {!!a.notify && onlyNotified && <span class="muted reason">the only admin who gets them</span>}
                </span>
              </form>
              <form method="post" action="/admin/admins/remove">
                <input type="hidden" name="iss" value={a.iss} />
                <input type="hidden" name="sub" value={a.sub} />
                <button class="secondary" disabled={off || props.admins.length === 1}>
                  Remove
                </button>
                {props.admins.length === 1 && <span class="muted reason">the last admin</span>}
              </form>
            </td>
          </tr>
        ))}
      </table>
      <h2>Add an admin</h2>
      <p class="muted">
        By email address: someone who already signed in with it (verified) is an admin at once; otherwise they get an
        invitation, and are an admin from their first sign-in.
      </p>
      <form method="post" action="/admin/admins/invite" class="inline">
        <input name="email" type="email" placeholder="Email address" required />
        <button disabled={off}>Add admin</button>
      </form>
      {props.invitations.length > 0 && (
        <table>
          {props.invitations.map((i) => (
            <tr>
              <td>{i.email}</td>
              <td class="muted">
                Invited as admin by {i.added_by}, {date(i.added_at)}; not signed in yet
              </td>
              <td class="actions">
                <form method="post" action="/admin/admins/invitations/remove">
                  <input type="hidden" name="email" value={i.email} />
                  <button class="secondary" disabled={off}>
                    Withdraw
                  </button>
                </form>
              </td>
            </tr>
          ))}
        </table>
      )}
    </AdminLayout>
  );
}

export function AdminLog(props: { frame: AdminFrame; log: Page<LogRow> }) {
  return (
    <AdminLayout {...props.frame}>
      {props.log.total === 0 && <p class="muted">Nothing yet.</p>}
      <table class="log">
        {props.log.rows.map((l) => (
          <tr>
            <td class="muted">{date(l.at)}</td>
            <td>{l.actor}</td>
            <td>{l.action}</td>
            <td>{l.subject}</td>
          </tr>
        ))}
      </table>
      <Pager page={props.log} base="/admin/log" />
    </AdminLayout>
  );
}

