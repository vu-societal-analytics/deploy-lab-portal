/** @jsxImportSource hono/jsx */
// The user's own pages: profile, two-factor sign-in, and the sign-in form of development mode.
import type { SetupMethod } from '../config.js';
import type { Place, UserRow } from '../db.js';
import { Layout, Message, day, type Ctx } from './layout.js';

/** The user's own profile: the name and address from the provider, and what they tell about themselves */
export function ProfilePage(props: { ctx: Ctx; user: UserRow; place?: Place; saved: boolean }) {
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
          {props.place && (
            <>
              <dt>In the lab as</dt>
              <dd>
                {props.ctx.isAdmin ? 'Lab admin' : props.place.type === 'student' ? 'Student' : 'Lab member'}
                {props.place.course && `, ${props.place.course}`}
                {props.place.ends_at && `, until ${day(props.place.ends_at)}`}
              </dd>
            </>
          )}
        </dl>
        {props.ctx.accountUrl && (
          <p class="muted">
            Your name and email address come from your account: change them in the <a href={props.ctx.accountUrl}>account settings</a>.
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

export type SetupResult = 'done' | 'cancelled' | 'failed';

/** Two-factor sign-in: what it is, and one button per way to set it up. methods: the ones with a direct link */
export function TwoFactorPage(props: { ctx: Ctx; active: boolean; methods: SetupMethod[]; result?: SetupResult; confirmUrl: string }) {
  const { ctx, methods } = props;
  return (
    <Layout ctx={ctx} title="Two-factor sign-in">
      <section class="card">
        <h1>Two-factor sign-in</h1>
        {props.result === 'done' && (
          <div class="note">
            <p>
              <strong>It's set up.</strong> You'll be asked for it at your next sign-in.
            </p>
            {!props.active && (
              <p>
                Need it now, for a service that requires it? <a href={props.confirmUrl}>Sign in with it</a>.
              </p>
            )}
          </div>
        )}
        {props.result === 'cancelled' && <div class="note">Nothing was changed.</div>}
        {props.result === 'failed' && <div class="banner">That didn't work. Try again, or use the account settings below.</div>}
        {props.active && <p>You signed in with a second factor: your account is well protected.</p>}
        <p>
          A second factor is something besides your password: with only your password, nobody can get in. We recommend it to
          everyone; some services require it.
        </p>
        <p>
          It belongs to your <strong>lab account</strong>. If you sign in with Google or GitHub, a second factor that you use there
          doesn't count here: set one up below. You then use it after signing in with Google or GitHub.
        </p>
        {methods.includes('passkey') && (
          <div class="choice">
            <h2>Passkey</h2>
            <p>The easiest: your fingerprint, face or PIN, on this device or your phone. Later you can sign in with only the passkey.</p>
            <a class="button" href="/two-factor/set-up/passkey">
              Set up a passkey
            </a>
          </div>
        )}
        {methods.includes('app') && (
          <div class="choice">
            <h2>Authenticator app</h2>
            <p>A code from an app on your phone, such as Google Authenticator, Microsoft Authenticator or 2FAS.</p>
            <a class={`button${methods.includes('passkey') ? ' secondary' : ''}`} href="/two-factor/set-up/app">
              Set up an app
            </a>
          </div>
        )}
        {ctx.accountUrl && (
          <p class="muted">
            {methods.length > 0 ? 'To see or remove what you set up: ' : 'Set it up in your '}
            <a href={ctx.accountUrl}>account settings</a>, under <em>Account security → Signing in</em>.
          </p>
        )}
      </section>
    </Layout>
  );
}

/** A service requires a second factor. afterRetry: they signed in again for it, but without one */
export function NeedsMfa(props: { ctx: Ctx; serviceName?: string; retryUrl: string; afterRetry: boolean }) {
  return (
    <Message ctx={props.ctx} title="Second factor required">
      <p>
        {props.serviceName ?? 'This page'} requires a sign-in with a second factor (a passkey or an authenticator app).
      </p>
      {props.afterRetry ? (
        <>
          <p>That sign-in didn't use one: your account has none yet. Set one up, then sign in with it.</p>
          <p class="buttons">
            <a class="button" href="/two-factor">
              Set up a second factor
            </a>
            <a class="button secondary" href={props.retryUrl}>
              Sign in with it
            </a>
          </p>
        </>
      ) : (
        <p class="buttons">
          <a class="button" href={props.retryUrl}>
            Sign in with your second factor
          </a>
          <a class="button secondary" href="/two-factor">
            I don't have one yet
          </a>
        </p>
      )}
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
          <label class="check">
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
