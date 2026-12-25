/** @jsxImportSource hono/jsx */
// The overview: the lab's services as cards, for everyone; how to get in, for who isn't in yet.
import type { Child } from 'hono/jsx';
import type { MemberType } from '../authz.js';
import type { RequestRow } from '../db.js';
import type { Link, Service } from '../settings.js';
import { Layout, Message, date, type Ctx } from './layout.js';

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

function Card(props: { href: string; name: string; description: string; icon?: string; labels: string[] }) {
  return (
    <li>
      <a href={props.href}>
        <CardIcon name={props.name} icon={props.icon} />
        <span class="text">
          <strong>{props.name}</strong>
          {props.description && <span>{props.description}</span>}
          {props.labels.length > 0 && <em>{props.labels.join(' · ')}</em>}
        </span>
      </a>
    </li>
  );
}

/** What stands between this visitor and the service */
function labels(s: Service, visitor: Visitor): string[] {
  const list: string[] = [];
  if (s.access !== 'public') {
    if (!visitor.signedIn) list.push('Sign in required');
    if (s.access === 'members' && visitor.kind !== 'member') list.push('For lab members');
    if (s.mfa === 'required') list.push('Second factor required');
  }
  if (!s.web) list.push('API');
  return list;
}

export type Visitor = { signedIn: boolean; kind: MemberType | null };

/** The services of the lab zone, and links to sites elsewhere, as cards. A service with only an API has no page of
 *  its own: its card goes to the API keys. */
function Cards(props: { services: Service[]; links: Link[]; visitor: Visitor }) {
  return (
    <ul class="services">
      {props.services.map((s) => (
        <Card href={s.web ? `https://${s.host}/` : '/api-keys'} name={s.name} description={s.description} icon={s.icon} labels={labels(s, props.visitor)} />
      ))}
      {props.links.map((l) => (
        <Card href={l.url} name={l.name} description={l.description} icon={l.icon} labels={[`Elsewhere: ${new URL(l.url).host}`]} />
      ))}
    </ul>
  );
}

/** The overview; children: what comes before it (how to sign in, or to become a member) */
export function Overview(props: { ctx: Ctx; services: Service[]; links: Link[]; visitor: Visitor; adviseMfa?: boolean; children?: Child }) {
  return (
    <Layout ctx={props.ctx} title="Lab services">
      {props.children}
      {props.adviseMfa && (
        <div class="banner advice">
          <p>
            <strong>Recommended: two-factor sign-in.</strong> It protects your account when someone gets hold of your password.
            Setting it up takes a minute.
          </p>
          <div class="buttons">
            <a class="button small" href="/two-factor">
              Set it up
            </a>
            <form method="post" action="/two-factor/later">
              <button class="secondary small">Don't show this again</button>
            </form>
          </div>
        </div>
      )}
      <h1>Lab services</h1>
      {props.services.length === 0 && props.links.length === 0 && <p class="muted">No services yet.</p>}
      <Cards services={props.services} links={props.links} visitor={props.visitor} />
    </Layout>
  );
}

export function SignInBox(props: { ctx: Ctx }) {
  return (
    <section class="card center">
      <h1>Welcome</h1>
      <p>Sign in to use the lab's services.{props.ctx.signInHint && ` ${props.ctx.signInHint}`}</p>
      <p>
        <a class="button" href="/login">
          Sign in
        </a>
      </p>
      <p class="muted">
        {props.ctx.registrationOpen
          ? 'First time? Your account is made when you sign in. Then request lab membership here, unless you were invited: an invitation works at once.'
          : 'No account yet? Ask a lab admin for an invitation.'}
      </p>
    </section>
  );
}

/** Someone who is signed in, but not in the lab: request membership. name, institution, department: what is known
 *  already (from the provider, an earlier request, or the profile), to fill in the form */
export function MembershipBox(props: {
  ctx: Ctx;
  verified: boolean;
  pending?: RequestRow;
  rejected?: RequestRow;
  serviceName?: string;
  /** They were in the lab until this time */
  endedAt?: number;
  name: string;
  institution: string;
  department: string;
}) {
  return (
    <section class="card">
      <h1>Lab membership</h1>
      {props.serviceName && <p>{props.serviceName} is only for lab members.</p>}
      {props.endedAt && <p>Your access to the lab ended on {date(props.endedAt).slice(0, 10)}.</p>}
      {props.pending ? (
        <p>
          Your request of {date(props.pending.created_at)} is waiting for a lab admin. You'll get an email when it's approved.
        </p>
      ) : props.rejected ? (
        <p>Your request of {date(props.rejected.created_at)} was not approved. Questions? Contact a lab admin.</p>
      ) : !props.verified ? (
        <p>
          You're signed in, but not a lab member. To request membership, first verify your email address
          {props.ctx.accountUrl ? <> in your <a href={props.ctx.accountUrl}>account settings</a></> : ' with your login provider'}, then sign out
          and in again.
        </p>
      ) : (
        <>
          <p>
            You're signed in as {props.ctx.email}, but not a lab member yet. Invited with another email address? Then sign out, and
            sign in with that one. Otherwise, request membership, and a lab admin will look at it.
          </p>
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
              Who are you, and what do you need? (e.g. your course, project or supervisor)
              <textarea name="message" rows={4} maxlength={2000}></textarea>
            </label>
            <button>Request membership</button>
          </form>
        </>
      )}
    </section>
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
