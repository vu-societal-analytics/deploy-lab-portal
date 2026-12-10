/** @jsxImportSource hono/jsx */
// The portal's pages: plain HTML and one stylesheet, in the look of the lab's login pages.
import type { Child } from 'hono/jsx';
import type { Link, Service } from './settings.js';
import type { AdminInvitationRow, AdminRow, InvitationRow, LogRow, MemberRow, Page, RequestRow, UserRow } from './db.js';

export type Ctx = {
  labName: string;
  accountUrl: string;
  registrationOpen: boolean;
  email?: string;
  /** The name from the provider, for the user menu */
  name?: string;
  isAdmin?: boolean;
};

const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');

export function Layout(props: { ctx: Ctx; title: string; children: Child }) {
  const { ctx } = props;
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${props.title} · ${ctx.labName}`}</title>
        <link rel="icon" href="/static/logo.svg" />
        <link rel="stylesheet" href="/static/style.css" />
      </head>
      <body>
        <header class="top">
          <a class="brand" href="/">
            <img src="/static/logo.svg" alt="" />
            <span>
              <span class="name">{ctx.labName}</span>
              <span class="sub">Lab services</span>
            </span>
          </a>
          {ctx.email && (
            <nav>
              {ctx.isAdmin && <a href="/admin">Admin</a>}
              {/* The user menu: a <details>, so it works without JavaScript (the portal's CSP allows none) */}
              <details class="usermenu">
                <summary>{ctx.name || ctx.email}</summary>
                <div class="menu">
                  <span class="muted">{ctx.email}</span>
                  <a href="/profile">Profile</a>
                  {ctx.accountUrl && <a href={ctx.accountUrl}>Sign-in &amp; security</a>}
                  <form method="post" action="/logout">
                    <button class="link">Sign out</button>
                  </form>
                </div>
              </details>
            </nav>
          )}
        </header>
        <main>{props.children}</main>
      </body>
    </html>
  );
}

/** The picture of a card: the icon from config/icons/, or else the first letter of the name on a colour */
function CardIcon(props: { name: string; icon?: string }) {
  if (props.icon) return <img class="icon" src={`/icons/${props.icon}`} alt="" />;
  const letter = [...props.name.trim()][0]?.toUpperCase() ?? '?';
  // One of six colours, the same for a name every time (no inline styles: the portal's CSP forbids them)
  const colour = [...props.name].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 6, 7);
  return (
    <span class={`icon letter c${colour}`} aria-hidden="true">
      {letter}
    </span>
  );
}

/** The services of the lab zone, and links to sites elsewhere, as cards */
function Cards(props: { services?: Service[]; links?: Link[] }) {
  return (
    <ul class="services">
      {(props.services ?? []).map((s) => (
        <li>
          <a href={`https://${s.host}/`}>
            <CardIcon name={s.name} icon={s.icon} />
            <span class="text">
              <strong>{s.name}</strong>
              {s.description && <span>{s.description}</span>}
              {s.mfa === 'required' && s.access !== 'public' && <em>Second factor required</em>}
            </span>
          </a>
        </li>
      ))}
      {(props.links ?? []).map((l) => (
        <li>
          <a href={l.url}>
            <CardIcon name={l.name} icon={l.icon} />
            <span class="text">
              <strong>{l.name}</strong>
              {l.description && <span>{l.description}</span>}
              <em>Elsewhere: {new URL(l.url).host}</em>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** links: the links shown to everyone (show: everyone) */
export function Welcome(props: { ctx: Ctx; links: Link[] }) {
  return (
    <Layout ctx={props.ctx} title="Welcome">
      <section class="card center">
        <h1>Lab services</h1>
        <p>Sign in to use the lab's services, with the same account as for the lab's other tools (such as AmCAT and AnnoTinder).</p>
        <p>
          <a class="button" href="/login">
            Sign in
          </a>
        </p>
        <p class="muted">
          {props.ctx.registrationOpen
            ? 'No account yet? Create one on the sign-in page, then request lab membership here.'
            : 'No account yet? Ask a lab admin for an invitation.'}
        </p>
      </section>
      {props.links.length > 0 && (
        <>
          <h2>Other tools</h2>
          <Cards links={props.links} />
        </>
      )}
    </Layout>
  );
}

/** confirmMfaUrl: a fresh sign-in with the second factor, after adding one (a new factor counts from the next sign-in) */
export function Home(props: { ctx: Ctx; services: Service[]; links: Link[]; hasMfa: boolean; confirmMfaUrl: string }) {
  return (
    <Layout ctx={props.ctx} title="Lab services">
      {!props.hasMfa && props.ctx.accountUrl && (
        <div class="banner">
          <p>
            <strong>Protect your account with a second factor.</strong> Add an authenticator app or a passkey under{' '}
            <a href={props.ctx.accountUrl}>Sign-in &amp; security</a> (you may have to enter your password there first).
            Some services require it.
          </p>
          <p>
            A new second factor counts from your next sign-in. Added one?{' '}
            <a class="button small" href={props.confirmMfaUrl}>
              Confirm it
            </a>{' '}
            <span class="muted">(sign in once with it; you stay signed in)</span>
          </p>
        </div>
      )}
      <h1>Lab services</h1>
      {props.services.length === 0 && props.links.length === 0 && <p class="muted">No services yet.</p>}
      <Cards services={props.services} links={props.links} />
    </Layout>
  );
}

/** name: from the provider (or earlier), to fill in the request form */
export function NotMember(props: {
  ctx: Ctx;
  verified: boolean;
  pending?: RequestRow;
  rejected?: RequestRow;
  serviceName?: string;
  /** What is known already (from the provider, an earlier request, or the profile), to fill in the request form */
  name: string;
  institution: string;
  department: string;
  /** The links shown to everyone (show: everyone) */
  links: Link[];
}) {
  return (
    <Layout ctx={props.ctx} title="Lab membership">
      <section class="card">
        <h1>Lab membership</h1>
        {props.serviceName && <p>{props.serviceName} is only for lab members.</p>}
        {props.pending ? (
          <p>
            Your request of {date(props.pending.created_at)} is waiting for a lab admin. You'll get an email when it's
            approved.
          </p>
        ) : props.rejected ? (
          <p>Your request of {date(props.rejected.created_at)} was not approved. Questions? Contact a lab admin.</p>
        ) : !props.verified ? (
          <p>
            You're signed in, but not a lab member. To request membership, first verify your email address
            {props.ctx.accountUrl ? <> under <a href={props.ctx.accountUrl}>Sign-in &amp; security</a></> : ' with your login provider'}, then sign
            out and in again.
          </p>
        ) : (
          <>
            <p>You're signed in, but not a lab member yet. Request membership, and a lab admin will look at it.</p>
            <form method="post" action="/request" class="stack">
              <label>
                Your name
                <input name="name" required maxlength={200} value={props.name} />
              </label>
              <label>
                <span>
              Institution <span class="muted">(optional)</span>
            </span>
                <input name="institution" maxlength={200} value={props.institution} />
              </label>
              <label>
                <span>
              Department <span class="muted">(optional)</span>
            </span>
                <input name="department" maxlength={200} value={props.department} />
              </label>
              <label>
                Who are you, and what do you need? (e.g. your project or supervisor)
                <textarea name="message" rows={4} maxlength={2000}></textarea>
              </label>
              <button>Request membership</button>
            </form>
          </>
        )}
      </section>
      {props.links.length > 0 && (
        <>
          <h2>Other tools</h2>
          <Cards links={props.links} />
        </>
      )}
    </Layout>
  );
}

/** A service that isn't running: Caddy couldn't connect to it */
export function Unavailable(props: { ctx: Ctx; serviceName: string; url?: string }) {
  return (
    <Message ctx={props.ctx} title="Not running">
      <p>{props.serviceName} is not running at the moment. Try again later; if it stays this way, contact a lab admin.</p>
      <p>
        {props.url && <><a href={props.url}>Try again</a> · </>}
        <a href="/">To the lab services</a>
      </p>
    </Message>
  );
}

/** Development mode (AUTH_DEV_MODE): sign in as anyone, without a password */
export function DevLogin(props: { ctx: Ctx; rd: string; stepUp: boolean }) {
  return (
    <Layout ctx={props.ctx} title="Sign in (development mode)">
      <section>
        <p>Development mode: no OIDC provider and no password. Sign in as any email address.</p>
        <form method="post" action="/login" class="stack">
          <label>
            Email address
            <input name="email" type="email" required value="admin@example.org" />
          </label>
          <label>
            <input name="mfa" type="checkbox" checked={props.stepUp} /> with a second factor
          </label>
          <input type="hidden" name="rd" value={props.rd} />
          {props.stepUp && <input type="hidden" name="step_up" value="1" />}
          <button>Sign in</button>
        </form>
      </section>
    </Layout>
  );
}

export function Message(props: { ctx: Ctx; title: string; children: Child }) {
  return (
    <Layout ctx={props.ctx} title={props.title}>
      <section class="card">
        <h1>{props.title}</h1>
        {props.children}
      </section>
    </Layout>
  );
}

/** serviceName: the service that requires it; none when confirming a new second factor from the overview */
export function NeedsMfa(props: { ctx: Ctx; serviceName?: string; retryUrl: string; afterRetry: boolean }) {
  return (
    <Message ctx={props.ctx} title="Second factor required">
      {props.serviceName && <p>{props.serviceName} requires a login with a second factor (an authenticator app or a passkey).</p>}
      {props.afterRetry ? (
        <p>
          That sign-in didn't use a second factor: your account has none yet. Add one under{' '}
          <a href={props.ctx.accountUrl}>Sign-in &amp; security</a> (you may have to enter your password there first), then{' '}
          <a href={props.retryUrl}>confirm it</a>.
        </p>
      ) : (
        <p>
          <a class="button" href={props.retryUrl}>
            Sign in with your second factor
          </a>
        </p>
      )}
    </Message>
  );
}

export const ADMIN_NOTES = [
  'invited',
  'added',
  'already-member',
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
export type BatchResult = { invited: number; added: number; already: number; invalid: number; invalidLines: string[] };

function noteText(note: AdminNote, email = ''): string {
  return {
    invited: `Invitation sent to ${email}: they become a member at their first sign-in with that address.`,
    added: `${email} had already signed in with that address, and is now a member.`,
    'already-member': `${email} is already a member.`,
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
  ['members', 'Members', '/admin/members'],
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
          Invited: {props.batch.invited} (members at their first sign-in). Members at once (they had already signed in):{' '}
          {props.batch.added}. Already members: {props.batch.already}. Lines that are not an email address: {props.batch.invalid}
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
                <button disabled={off}>Approve</button>
              </form>
              <form method="post" action={`/admin/requests/${r.id}/reject`}>
                <button class="secondary" disabled={off}>
                  Reject
                </button>
              </form>
            </td>
          </tr>
        ))}
      </table>
    </AdminLayout>
  );
}

export function AdminInvite(props: { frame: AdminFrame; invitations: InvitationRow[] }) {
  const off = !props.frame.recent;
  return (
    <AdminLayout {...props.frame}>
      <p class="muted">
        Someone who signs in with this address (verified) becomes a member. They get an email; if they have no account yet,
        they create one with this address.
      </p>
      <form method="post" action="/admin/invitations" class="inline">
        <input name="email" type="email" placeholder="Email address" required />
        <input name="name" placeholder="Name" required maxlength={200} />
        <button disabled={off}>Invite</button>
      </form>
      <details class="batch">
        <summary>Invite several people at once</summary>
        <form method="post" action="/admin/invitations/batch" class="stack">
          <label>
            One per line: an email address, optionally followed by a comma and a name
            <textarea name="list" rows={6} placeholder={'jane@example.org, Jane Doe\njohn@example.org'}></textarea>
          </label>
          <label class="check">
            <input type="checkbox" name="send_email" /> Send each of them an email (an invitation, or a welcome for those who
            become members at once)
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

export function AdminMembers(props: { frame: AdminFrame; members: Page<MemberRow>; q: string; isAdmin: (m: MemberRow) => boolean }) {
  const off = !props.frame.recent;
  return (
    <AdminLayout {...props.frame}>
      <form method="get" action="/admin/members" class="inline search">
        <input name="q" type="search" value={props.q} placeholder="Search by name, email address, institution or department" />
        <button class="secondary">Search</button>
      </form>
      {props.members.total === 0 && <p class="muted">{props.q ? 'Nobody found.' : 'No members yet.'}</p>}
      <table>
        {props.members.rows.map((m) => (
          <tr>
            <td>
              <strong>{m.name ?? m.email}</strong>
              {props.isAdmin(m) && <span class="tag">admin</span>}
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
              Added by {m.added_by}, {date(m.added_at)}
              <br />
              Last sign-in {date(m.last_login)}
            </td>
            <td class="actions">
              {!props.isAdmin(m) && (
                <form method="post" action="/admin/members/remove">
                  <input type="hidden" name="iss" value={m.iss} />
                  <input type="hidden" name="sub" value={m.sub} />
                  <button class="secondary" disabled={off}>
                    Remove
                  </button>
                </form>
              )}
            </td>
          </tr>
        ))}
      </table>
      <Pager page={props.members} base={props.q ? `/admin/members?q=${encodeURIComponent(props.q)}` : '/admin/members'} />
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

/** The user's own profile: the name and address from the provider, and what they tell about themselves */
export function ProfilePage(props: { ctx: Ctx; user: UserRow; saved: boolean }) {
  const u = props.user;
  return (
    <Layout ctx={props.ctx} title="Profile">
      <section class="card">
        <h1>Profile</h1>
        {props.saved && <div class="note">Saved.</div>}
        <dl class="facts">
          <dt>Name</dt>
          <dd>{u.name ?? <span class="muted">none</span>}</dd>
          <dt>Email address</dt>
          <dd>{u.email}</dd>
        </dl>
        {props.ctx.accountUrl && (
          <p class="muted">
            Your name and email address come from your account: change them in{' '}
            <a href={props.ctx.accountUrl}>Sign-in &amp; security</a>.
          </p>
        )}
        <form method="post" action="/profile" class="stack">
          <label>
            <span>
              Institution <span class="muted">(optional)</span>
            </span>
            <input name="institution" maxlength={200} value={u.institution ?? ''} placeholder="e.g. Vrije Universiteit Amsterdam" />
          </label>
          <label>
            <span>
              Department <span class="muted">(optional)</span>
            </span>
            <input name="department" maxlength={200} value={u.department ?? ''} placeholder="e.g. Communication Science" />
          </label>
          <p class="muted">Only for the lab admins, so they know who you are.</p>
          <button>Save</button>
        </form>
        <p class="muted">
          Account ID: <code>{u.sub}</code>
        </p>
      </section>
    </Layout>
  );
}
