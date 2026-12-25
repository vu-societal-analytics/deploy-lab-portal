/** @jsxImportSource hono/jsx */
// The frame of every page, and the parts that several pages use: plain HTML and one stylesheet, in the look of the
// lab's login pages.
import type { Child } from 'hono/jsx';

export type Ctx = {
  labName: string;
  accountUrl: string;
  registrationOpen: boolean;
  /** Which accounts people can sign in with (SIGN_IN_HINT) */
  signInHint: string;
  email?: string;
  /** The name from the provider, for the user menu */
  name?: string;
  isAdmin?: boolean;
  /** Can make API keys: in the lab, and there are services with an API */
  hasApi?: boolean;
};

export const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');
/** Only the day, in the server's time zone */
export const day = (t: number) => new Date(t * 1000).toLocaleDateString('sv');
export const count = (n: number) => n.toLocaleString('en-GB');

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
          {!ctx.email && (
            <nav>
              <a class="button small" href="/login">
                Sign in
              </a>
            </nav>
          )}
          {ctx.email && (
            <nav>
              {ctx.hasApi && <a href="/api-keys">API keys</a>}
              {ctx.isAdmin && <a href="/admin">Admin</a>}
              {/* The user menu: a <details>, so it works without JavaScript (the portal's CSP allows none) */}
              <details class="usermenu">
                <summary>{ctx.name || ctx.email}</summary>
                <div class="menu">
                  <span class="muted">{ctx.email}</span>
                  <a href="/profile">Profile</a>
                  <a href="/two-factor">Two-factor sign-in</a>
                  {ctx.accountUrl && <a href={ctx.accountUrl}>Account settings</a>}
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


export const NotFound = (props: { ctx: Ctx }) => (
  <Message ctx={props.ctx} title="Not found">
    <p>
      <a href="/">To the lab services</a>.
    </p>
  </Message>
);
