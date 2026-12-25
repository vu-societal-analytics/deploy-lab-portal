/** @jsxImportSource hono/jsx */
// API keys: what they are for, the user's keys, making a new one, and how much of the limits is used.
import { KEY_DAYS, MAX_KEYS } from '../apikeys.js';
import type { ApiKeyRow } from '../db.js';
import type { Plan, Service } from '../settings.js';
import { Layout, count, day, type Ctx } from './layout.js';

/** An example in R for the first path of a service: the format of decision models, or otherwise a plain request */
function example(service: Service): string {
  const path = service.apiPaths.find((p) => p === '/v1/systemone') ?? service.apiPaths[0].replace('*', '');
  const body =
    path === '/v1/systemone'
      ? `
  req_body_json(list(
    state = "The new law is a disaster for students.",
    questions = list(
      tone = list(
        type = "choice",
        instructions = "What is the tone of this text?",
        criteria = list(positive = "Approving", negative = "Critical", neutral = "Neither")
      )
    )
  )) |>`
      : '';
  return `library(httr2)

answer <- request("https://${service.host}${path}") |>
  req_auth_bearer_token(Sys.getenv("LAB_API_KEY")) |>${body}
  req_retry(max_tries = 5) |>   # waits when you reach the limit
  req_perform() |>
  resp_body_json()`;
}

export type KeysProblem = 'name' | 'services' | 'days' | 'too-many' | 'not-recent';
const PROBLEMS: Record<KeysProblem, string> = {
  name: 'Give the key a name.',
  services: 'Choose at least one service.',
  days: 'Choose how long the key is valid.',
  'too-many': `You can have at most ${MAX_KEYS} keys: revoke one first.`,
  'not-recent': 'You signed in too long ago to make a key. Sign in again first.',
};

export function ApiKeysPage(props: {
  ctx: Ctx;
  keys: ApiKeyRow[];
  /** The services this person can use with a key */
  services: Service[];
  plan: Plan;
  /** Requests today, per service */
  today: Map<string, number>;
  hasMfa: boolean;
  /** Signed in recently enough to make a key */
  recent: boolean;
  signInUrl: string;
  /** A key that was just made: shown once */
  created?: { key: string; name: string };
  problem?: KeysProblem;
}) {
  const { services, plan } = props;
  const nameOf = (id: string) => services.find((s) => s.id === id)?.name ?? id;
  return (
    <Layout ctx={props.ctx} title="API keys">
      <h1>API keys</h1>
      <p>
        With an API key, your own scripts (in R, for example) can use the lab's services. A key works like a password: whoever has it
        can use the services as you. Don't share it, and don't put it in a script or on GitHub.
      </p>
      {props.problem && <div class="banner">{PROBLEMS[props.problem]}</div>}
      {props.created && (
        <div class="note">
          <p>
            <strong>Your new key, "{props.created.name}".</strong> Copy it now: it is shown only once.
          </p>
          <pre class="key">
            <code>{props.created.key}</code>
          </pre>
          <p>
            In R, run <code>usethis::edit_r_environ()</code>, add the line below to that file, save it, and restart R:
          </p>
          <pre>
            <code>LAB_API_KEY={props.created.key}</code>
          </pre>
        </div>
      )}

      <h2>Your keys</h2>
      {props.keys.length === 0 && <p class="muted">No keys yet.</p>}
      {props.keys.length > 0 && (
        <table>
          {props.keys.map((k) => (
            <tr>
              <td>
                <strong>{k.name}</strong>
                <br />
                <span class="muted">{k.hint}</span>
              </td>
              <td>{k.services.split(' ').map(nameOf).join(', ')}</td>
              <td class="muted">
                Valid until {day(k.expires_at)}
                <br />
                {k.last_used ? `Last used ${day(k.last_used)}` : 'Not used yet'}
              </td>
              <td class="actions">
                <form method="post" action="/api-keys/revoke">
                  <input type="hidden" name="id" value={k.id} />
                  <button class="secondary">Revoke</button>
                </form>
              </td>
            </tr>
          ))}
        </table>
      )}

      <h2>New key</h2>
      {services.length === 0 ? (
        <p class="muted">There are no services that you can use with an API key.</p>
      ) : (
        <>
          {!props.recent && (
            <div class="banner">
              To make a key, you need to have signed in recently. <a href={props.signInUrl}>Sign in again</a>
            </div>
          )}
          <form method="post" action="/api-keys" class="stack panel">
            <label>
              Name (what you will use it for)
              <input name="name" required maxlength={100} placeholder="e.g. Content analysis course, my laptop" />
            </label>
            <fieldset>
              <legend>For</legend>
              {services.map((s) => {
                const needsMfa = s.mfa === 'required' && !props.hasMfa;
                return (
                  <label class="check">
                    <input type="checkbox" name="service" value={s.id} checked={services.length === 1 && !needsMfa} disabled={needsMfa} />
                    <span>
                      {s.name}
                      {needsMfa && (
                        <span class="muted reason">
                          Needs a <a href="/two-factor">second factor</a>: sign in with one first
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </fieldset>
            <label>
              Valid for
              <select name="days">
                {KEY_DAYS.map((d) => (
                  <option value={String(d)} selected={d === 90}>
                    {d} days
                  </option>
                ))}
              </select>
            </label>
            <button disabled={!props.recent}>Make a key</button>
          </form>

          <h2>Your limits</h2>
          <p class="muted">
            Plan: {plan.name}. The limits are for all your keys together. Over a limit, a service answers with status 429 and the header{' '}
            <code>Retry-After</code>: the number of seconds to wait.
          </p>
          <table class="grid">
            <tr>
              <th>Service</th>
              <th>Per minute</th>
              <th>Per day</th>
              <th>Today</th>
            </tr>
            {services.map((s) => {
              const limits = plan.services[s.id] ?? plan;
              return (
                <tr>
                  <td>{s.name}</td>
                  <td>{count(limits.perMinute)}</td>
                  <td>{count(limits.perDay)}</td>
                  <td>{count(props.today.get(s.id) ?? 0)}</td>
                </tr>
              );
            })}
          </table>
          <p class="muted">The portal counts your requests. It doesn't store what is in them.</p>

          <h2>In R</h2>
          {services.map((s) => (
            <details class="batch" open={services.length === 1}>
              <summary>{s.name}</summary>
              <p class="muted">
                Address: <code>https://{s.host}</code>, for {s.apiPaths.join(', ')}
              </p>
              <pre>
                <code>{example(s)}</code>
              </pre>
            </details>
          ))}
        </>
      )}
    </Layout>
  );
}
