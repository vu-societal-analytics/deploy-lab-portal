# deploy-lab-portal

The front door of the lab server: **Caddy** (HTTPS for `lab.<domain>` and every service under it) and
the **portal**, a small Hono app that

- signs people in with the lab's OIDC provider (the same Keycloak realm as AmCAT and AnnoTinder, following
  the lab's Authentication standard),
- decides for Caddy who may use which service (forward auth),
- shows the lab's services to everyone, and which of them need signing in,
- handles who belongs to the lab, as lab member or as student: requests (the admins get an email, and
  approve them on the admin page) and invitations by email address,
- lets people make API keys, to use services from their own scripts (R, for example), with rate limits.

Background and the full server setup: the lab's infrastructure documentation
(Servers → Lab server, Installation guides → Lab server).

## How it fits together

```
browser ──► Caddy :443 ──► lab.<domain>            ──► portal (overview, login, membership, API keys, admin)
script  ──►           └──► <service>.lab.<domain>  ──► forward auth: portal /auth ──► allowed? ──► the service
```

For every request to a service, Caddy asks the portal. The portal answers: allowed (and Caddy passes
the person's account ID and email address to the service), sign in first, or a page that explains why
not (not a member yet: request membership; lab members only; a second factor needed: how to add one; admins only).
Scripts with an API key get an answer in JSON instead of a page. The portal's own login cookie and API keys
stop at Caddy: no service ever receives them.
When a service isn't running (Caddy can't connect to it), Caddy sends browsers to the portal's page
that says so, instead of a bare error; other clients get a short `503`.

**Settings are files on the server; everything the app changes is in its database.**

| where                   | what                                                                     | changed by |
|-------------------------|--------------------------------------------------------------------------|------------|
| `config/services.yml`   | the services: address, upstream, who may use them, second factor or not, API paths; the plans (rate limits) | admins, over SSH |
| `config/icons/`         | images for the cards on the portal (`icon:` in `services.yml`)            | admins, over SSH |
| `config/caddy/*.caddy`  | other sites on this server, outside the lab zone (plain Caddy configuration) | admins, over SSH |
| `.env`                  | the provider, the client secret, email, session times                    | admins, over SSH |
| `data/portal.db`        | users, members and students, invitations, requests, sessions, API keys (only their hash), usage counts, the log (SQLite) | the portal |

So the admin page can only change who belongs to the lab, and which plan they have: someone who takes over an admin's browser can't open
a service to everyone or make themselves admin. The portal turns `services.yml` into `caddy/Caddyfile`,
and Caddy reloads it. A daily copy of the database (without sessions) goes to `backups/`.

### People: by account, not by email address

The portal knows people by the provider's issuer and account ID (`iss` and `sub`), like AmCAT and
AnnoTinder. The email address is stored too (updated at every sign-in), for email and to show who is who.

- **Everyone who signs in** gets a row in `users`. Not a member yet: they can request membership,
  once their email address is verified by the provider.
- **Invitations:** an admin invites an email address on the admin page (the person gets an email). The
  first sign-in with that address, verified by the provider, makes them a member; the invitation is then
  used up. Someone who already signed in with that verified address becomes a member at once.
- **Admins** are in the database too, managed on the admin page (**Admins** tab) by email address: someone
  who already signed in with it becomes admin at once, otherwise at their first sign-in. Every change to the
  admins is emailed to all admins, and needs a recent login with a second factor; the last admin can't be
  removed. Per admin a switch for the emails about membership requests (at least one admin keeps them).
  The first admin comes from `ADMIN_EMAIL` in `.env`: while there are no admins at all, the verified
  account with that address becomes admin at sign-in. (Until v0.1.1 the admins were in `config/admins.yml`:
  at the first start of a newer version they move into the database, and that file is no longer used.)
- **Lab members and students:** everyone in the lab is one of the two. A student can use the services with
  `access: students`, not those for members, and can have a course (only a label, to find and invite a group) and
  an end date: after it, their access and their API keys stop working. Admins choose the type when they invite
  someone or approve a request, and can change it later (**People** tab, click the name). To invite a whole
  course: paste the list of addresses.
- **Profile:** everyone can give an institution and a department (both optional, only information for the
  admins) on the request form and on their **Profile** page (the user menu, top right), which also shows
  their account ID.
- **Services receive** `X-Auth-Request-User` (the account ID: use this to recognize people) and
  `X-Auth-Request-Email` (only when the provider verified the address). Caddy removes both from incoming requests, so
  they can't be forged. A service must refuse requests without `X-Auth-Request-User`.

### Access rules

| `access`   | who                                                          |
|------------|--------------------------------------------------------------|
| `students` | students, lab members and admins                             |
| `members`  | lab members and admins (default)                             |
| `admins`   | lab admins                                                   |
| `public`   | anyone (no lab login: the service has its own, or is public) |

**The overview is public:** anyone sees the names and descriptions of the services, with a label for who can use
them. Services for admins only show up for admins, and `show: false` hides a service for everyone.

**A second factor** is optional for everyone, unless a service requires it: `mfa: required` (only with a login with a
second factor: the `amr` claim contains `mfa`) or `mfa: optional` (default). Email, Google and GitHub all count as one
factor, also when someone uses a second factor at Google. The portal recommends a second factor to people without one
(they can hide that), and its **Two-factor sign-in** page has a button per method that goes straight to setting up
a passkey or an authenticator app in Keycloak, and back. That is Keycloak's `kc_action`; other providers: see
`OIDC_SETUP_PASSKEY_ACTION` in `.env.example`. A new factor counts from the next sign-in, so the portal offers
"Confirm it": one sign-in with it, without signing out.

Admin changes always need a login with a second factor: at most an hour ago (`AUTH_STEP_UP_MAX_AGE`),
and at most 15 minutes since that login or the last admin change (`AUTH_STEP_UP_IDLE`; each change
renews it, like GitHub's "sudo mode"). Otherwise the admin page asks to sign in again.

**An app with its own login** (and its own API keys for scripts) is `access: public`: it handles all
of its access itself, and the portal's API keys don't work there. Everything else is behind the lab login;
scripts use an API key.

### API keys and plans

A service that lists paths under `api:` in `services.yml` can be used from scripts, with a key that people make on
the portal's **API keys** page. The page also has an example in R for each service.

```yaml
services:
  decide:
    name: Decision model
    upstream: 127.0.0.1:8100    # the port where the model server listens
    access: students
    web: false                  # only an API, no website
    api: [/v1/systemone]
```

- **The key** goes in the header `Authorization: Bearer lab_...`. The service doesn't receive it: it gets
  `X-Auth-Request-User` and `X-Auth-Request-Email`, as for a browser. So the service itself needs no keys, but it
  must only listen on `127.0.0.1` (or behind a firewall): whoever reaches its port directly passes the portal by.
- **Rules:** the key works for the services that its owner chose, on the paths under `api:`, and as long as its owner
  has access: every request is checked against the current rules. A service with `mfa: required` only accepts keys
  that were made after a login with a second factor.
- **Making one** needs a recent login (`AUTH_STEP_UP_MAX_AGE`, `AUTH_STEP_UP_IDLE`; no second factor). A key is shown
  once, is valid for 30, 90 or 180 days, and can be revoked. At most 10 per person.
- **Limits:** requests per minute and per day (until midnight), per person and per service: a second key doesn't give
  more. The defaults are 60 and 5,000 for students, 120 and 20,000 for lab members. Change them under `plans:` in
  `services.yml`, also per service, or add larger plans, which admins can give to a person on the **People** tab.
- **Over the limit:** status `429` with `Retry-After` (seconds). Every answer has `X-RateLimit-Limit`,
  `X-RateLimit-Remaining` and `X-RateLimit-Reset`, about the limit that is closest. In R, `httr2::req_retry()` waits
  by itself.
- **What it doesn't do:** the portal counts requests, not tokens or how many run at once: a model server needs its own
  limits for the length of a request and for its queue. Refused requests don't count for the limits.
- **What is stored:** the number of requests per person, service and day, for 90 days. Not what is in them.
- **To stop someone's keys**, remove them from the lab. Disabling them in Keycloak ends their sessions, **not** their
  API keys: the portal doesn't ask Keycloak about a key.

### Sessions

One sign-in for the whole lab zone (a cookie on `lab.<domain>`, holding a random token; the database
only has its hash). The portal keeps its own sessions, with its own time limits, and checks them with
Keycloak (as the lab's Authentication standard prescribes):

- **Limits:** 30 minutes without use, 24 hours in total (`AUTH_SESSION_IDLE`, `AUTH_SESSION_MAX`):
  OWASP's idle and absolute timeouts, within NIST SP 800-63B-4's limits for logins with a second factor.
- **Per app:** an app can have its own limits in `services.yml` (`session_idle`, `session_max`), e.g.
  a notebook server that computes for hours while the user does nothing. The session then counts for
  that app under its limits; the portal and other apps keep the defaults. Any request counts as activity.
- **The session check** (`OIDC_SESSION_CHECK`, on by default): right after the sign-in the portal asks for an
  offline token, in a second step without a page. (Not in the sign-in itself: Keycloak then keeps no session in the
  browser, and every other app asks for the password again.) This is a token which Keycloak lists as a session of the portal (in the user's **Device activity**, and
  for admins on the user's **Sessions** tab). While the session is used, the portal checks that token
  with Keycloak at most every 5 minutes (`OIDC_SESSION_CHECK_INTERVAL`). When Keycloak has ended it, the
  portal session ends too: the user signed out that device (or all devices) in the account console, an
  admin signed out the user or that session, or the user was disabled. The portal also takes over the
  current email address and name (e.g. after a change in the account settings). When Keycloak can't be reached, the session
  stays, and the portal checks again later. The refresh token is only stored in the database (not in
  the daily copy).
- **Sign-out:** in the portal, which also ends the Keycloak session and the portal's offline token (so
  the next sign-in, to any app, asks for the password again). A sign-out in another app doesn't end the
  portal's session: apps don't depend on each other's sign-out. A portal session that expires is **not** ended in
  Keycloak: revoking one offline token there also ends the browser's Keycloak session and every other portal session
  that came from it, so people would have to sign in again for no reason. Keycloak removes it after its own limit.
- **Locking someone out:** removing a member ends their portal sessions at once (and their offline
  tokens), and their API keys. To lock someone out of every app, **disable them in Keycloak**: apps with the session check
  (like the portal) sign them out within 5 minutes. An admin's **Sign out** on the user's page in
  Keycloak does the same, without disabling them. A new password set by an admin doesn't end any
  session: sign the user out as well.

## Setup

On the lab server, in `/opt/lab-portal`, as the account that owns the apps (`sal` on our servers):

1. **Keycloak**: in the realm (the one AmCAT and AnnoTinder use), create the client `lab-portal`:
   - Client authentication **on** (confidential), Standard flow only, PKCE method **S256**
   - Valid redirect URI: `https://<LAB_DOMAIN>/callback`
   - Valid post logout redirect URI: `https://<LAB_DOMAIN>/signed-out`
   - Front channel logout **off**
   - Advanced → Advanced settings: **Client Offline Session Idle** at least the portal's longest idle time plus
     `OIDC_SESSION_CHECK_INTERVAL` (by default 30 + 5 minutes; use 40), and **Client Offline Session Max** at least
     its longest session (by default 24 hours); longer if an app in `services.yml` has longer `session_idle` or
     `session_max`. The portal warns in its log when Keycloak's limit is shorter. With an idle time of exactly 30
     minutes, sessions can end up to 5 minutes early.
   - Copy the client secret (Credentials tab).

   The portal needs the claims `email`, `email_verified` and `amr` (with `mfa` after a second factor),
   the scope `offline_access` (optional for the client, which is Keycloak's default) for the session
   check, and the scope `profile` for the name (optional: without one, the portal shows the email
   address). For the direct links to setting up a second factor, the realm's required actions **Configure OTP** and
   **Webauthn Register Passwordless** must be enabled (Authentication → Required actions).
2. **Download and fill in the settings** (the version: see the repository's tags):
   ```bash
   sudo mkdir /opt/lab-portal && sudo chown sal:sal /opt/lab-portal && sudo chmod 750 /opt/lab-portal
   cd /opt/lab-portal && sudo -u sal mkdir -p config/caddy config/icons caddy data backups
   V=v0.2.0; R=https://raw.githubusercontent.com/vu-societal-analytics/deploy-lab-portal/$V
   sudo -u sal curl -fsSLO $R/compose.yml
   sudo -u sal curl -fsSL -o .env $R/.env.example && sudo -u sal chmod 600 .env
   sudo -u sal curl -fsSL -o config/services.yml $R/config/services.example.yml
   echo "APP_USER=$(id -u sal):$(id -g sal)"                    # put this line in .env
   sudoedit -u sal .env                                        # fill in: APP_USER, LAB_DOMAIN, OIDC_*, SMTP_*
   ```
   The portal runs as `sal` (`APP_USER`: a container only knows users by number, so it gets `sal`'s
   number). So everything it writes (`data/`, `backups/`, `caddy/Caddyfile`) belongs to `sal`, like the
   rest of `/opt/lab-portal`.
3. **Start** (ports 80 and 443 must be free: stop any other web server first):
   ```bash
   sudo docker compose pull && sudo docker compose up -d
   sudo docker compose logs -f
   ```
4. **DNS**: `lab.<domain>` and `*.lab.<domain>` point to the server. Caddy gets a certificate per
   address from Let's Encrypt.
5. **The first admin**: `ADMIN_EMAIL` in `.env` (your own address). Sign in on `https://<LAB_DOMAIN>` with
   that address: the **Admin** link appears. Add the other admins on the **Admins** tab.

## Daily use

- **Lab members and students**: on `https://<LAB_DOMAIN>/admin`, in tabs: approve or reject requests, invite people
  by email address (one, or a pasted list at once, with or without invitation emails), find people (search, 50 per
  page), change someone's type, end date or plan, see how much they use the API, remove them, and the log.
- **Add or change a service**: edit `config/services.yml`. The portal checks the file; when it is
  invalid it keeps the previous settings and logs why (`docker compose logs portal`).
- **A site elsewhere on the portal** (e.g. AmCAT on another server): add it under `links:` in
  `services.yml`, with `show: everyone` to also show it before signing in. Only a link: the site
  handles its own login.
- **Icons for the cards:** put an image in `config/icons/` (svg, png, jpg or webp, at most 1 MB) and
  set `icon: <file>` on the service or link. Without one, the card shows the first letter of the name.
- **An old address that moved** (e.g. under `lab.`): add it under `redirects:` in `services.yml`.
- **Another site on this server, outside the lab zone** (e.g. an app at its own address): a file
  `config/caddy/<name>.caddy` with plain Caddy configuration, which the portal never changes, e.g.
  ```
  llm.societal-analytics.nl {
      reverse_proxy 127.0.0.1:3000
  }
  ```
  Create it with `sudoedit -u sal config/caddy/llm.caddy`, then reload Caddy (it only reloads by itself
  for `services.yml`): `sudo docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`. These
  sites have no lab login. Never an address under `lab.`: such a site would get the lab's login cookie,
  so those go in `services.yml`.
- **Admins**: on the admin page, **Admins** tab.
- **Update**: download the `compose.yml` of the new version (it names its own image), then
  `sudo docker compose pull && sudo docker compose up -d`. If the portal then refuses to start with
  "has database version", the database is from a newer version than the portal: see the release notes.

### Upgrading from v0.2.0

1. Stop the portal and **copy `data/`**: the new version changes the database, and v0.2.0 can't open it afterwards.
   Everyone who is a member stays a lab member.
2. In Keycloak, set the client's **Client Offline Session Idle** to 40 minutes (see Setup).
3. Look through `services.yml`: the names and descriptions of services are now **shown to everyone**, also before
   signing in. Hide one with `show: false`. Services stay closed as they were; nothing has an API until it has `api:`.
4. Optional: `SIGN_IN_HINT` in `.env`.

## Settings (.env)

See `.env.example`. Besides those, for tests only: `AUTH_INSECURE_DISABLE_2FA`,
`AUTH_INSECURE_DISABLE_EMAIL_VERIFICATION` (the lab's Authentication standard), and
`TEST_ALLOW_HTTP_ISSUER`, `TEST_LOCAL_CERTS`; and for your own computer only: `AUTH_DEV_MODE`
(see Development and tests).

## Development and tests

**Releases:**

1. Set the new version in `compose.yml` (the `image:` line, e.g. `lab-portal:0.2.0`), commit and push to `main`.
2. On GitHub: **Releases → Draft a new release**, tag `v0.2.0` (with a `v`; created on `main`), publish.
3. GitHub Actions (`.github/workflows/image.yml`) runs the tests and publishes
   `ghcr.io/vu-societal-analytics/lab-portal:0.2.0` (without the `v`); if the tests fail, nothing is published.
4. On the server: download the `compose.yml` of the new version, then `sudo docker compose pull && sudo docker compose up -d`.

**Trying a change on your own computer:** `cd portal && npm ci && npm run dev`, then open
http://localhost:3000. This is development mode (`AUTH_DEV_MODE`): no Keycloak and no Docker; you
sign in by typing any email address, and emails are printed in the terminal. Details:
[dev/README.md](dev/README.md).

```bash
cd portal
npm test            # unit tests: access rules, settings, Caddyfile, login, users and members, API keys, email, backups, development mode
```

**End-to-end test** (`test/e2e`): Keycloak with a minimal realm (`realm.json`: only what the
Authentication standard asks of a provider, not our production realm), a mail catcher, the portal's
Docker image and Caddy, and a browser that goes through login, requests, invitations, access per
service, students, 2FA, API keys and their limits, sign-out, the session check (sessions ended in Keycloak end in
the portal), one sign-in for several apps, signing in in two tabs, and settings reloads. Takes about 3 minutes;
Linux only (it uses Docker's host network), and ports 80, 443, 1025, 3000, 8025 and 8080 on this machine (not on the server).

```bash
cd test/e2e
npm ci && npx playwright install chromium   # once
./run.sh
```

Files in `portal/src`:

| file                | what                                                                       |
|---------------------|----------------------------------------------------------------------------|
| `server.ts`         | start: settings, Caddyfile, database, OIDC (none in development mode), timers |
| `app.tsx`           | puts the routes together: security headers, static files, errors           |
| `context.ts`        | what the routes share: the session, who someone is, recent login           |
| `routes/access.ts`  | forward auth for Caddy: browsers with a session, scripts with an API key   |
| `routes/*.tsx`      | the pages' routes: login, overview, account, API keys, admin                |
| `views/*.tsx`       | the pages                                                                  |
| `authz.ts`          | the access decision per service, and safe return addresses                 |
| `oidc.ts`           | OIDC login (PKCE, state, nonce), the session check, sign-out               |
| `apikeys.ts`        | what an API key looks like, and for which paths it is                      |
| `limits.ts`         | the rate limits                                                            |
| `settings.ts`       | reads and validates services.yml, reloads on change                        |
| `admins.ts`         | the first admin (ADMIN_EMAIL), and admins.yml of v0.1.1 moved once         |
| `caddy.ts`          | the Caddyfile from services.yml                                            |
| `db.ts`             | the SQLite database and its daily copy                                     |
| `batch.ts`          | reads a pasted list of people to invite                                    |
| `mail.ts`           | notifications to admins (throttled, daily reminder), invitations, welcome  |
| `config.ts`         | the settings from the environment                                          |
