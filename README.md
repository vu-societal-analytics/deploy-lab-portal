# deploy-lab-portal

The front door of the lab server: **Caddy** (HTTPS for `lab.<domain>` and every service under it) and
the **portal**, a small Hono app that

- signs people in with the lab's OIDC provider (the same Keycloak realm as AmCAT and AnnoTinder, following
  the lab's Authentication standard),
- decides for Caddy who may use which service (forward auth),
- lists the services a person can use,
- handles lab membership: requests (the admins get an email, and approve them on the admin page) and
  invitations by email address.

Background and the full server setup: the lab's infrastructure documentation
(Servers → Lab server, Installation guides → Lab server).

## How it fits together

```
browser ──► Caddy :443 ──► lab.<domain>            ──► portal (login, overview, membership, admin)
                      └──► <service>.lab.<domain>  ──► forward auth: portal /auth ──► allowed? ──► the service
```

For every request to a service, Caddy asks the portal. The portal answers: allowed (and Caddy passes
the person's account ID and email address to the service), sign in first, or a page that explains why
not (not a member yet: request membership; a second factor needed: how to add one; admins only).
When a service isn't running (Caddy can't connect to it), Caddy sends browsers to the portal's page
that says so, instead of a bare error; other clients get a short `503`.

**Settings are files on the server; everything the app changes is in its database.**

| where                   | what                                                                     | changed by |
|-------------------------|--------------------------------------------------------------------------|------------|
| `config/services.yml`   | the services: address, upstream, who may use them, second factor or not  | admins, over SSH |
| `config/icons/`         | images for the cards on the portal (`icon:` in `services.yml`)            | admins, over SSH |
| `config/caddy/*.caddy`  | other sites on this server, outside the lab zone (plain Caddy configuration) | admins, over SSH |
| `.env`                  | the provider, the client secret, email, session times                    | admins, over SSH |
| `data/portal.db`        | users, members, invitations, requests, sessions, the log (SQLite)        | the portal |

So the admin page can only change who is a member: someone who takes over an admin's browser can't open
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
- **Profile:** everyone can give an institution and a department (both optional, only information for the
  admins) on the request form and on their **Profile** page (the user menu, top right), which also shows
  their account ID.
- **Services receive** `X-Auth-Request-User` (the account ID: use this to recognize people) and
  `X-Auth-Request-Email`. Caddy removes both from incoming requests, so they can't be forged.

### Access rules

| `access`  | who                                                         |
|-----------|-------------------------------------------------------------|
| `members` | lab members and admins                                      |
| `admins`  | lab admins                                                  |
| `public`  | anyone (no lab login: the service has its own, or is public) |

Every `members` or `admins` service sets `mfa`: `required` (only with a login with a second factor: the
`amr` claim contains `mfa`) or `optional`. The portal asks everyone without a second factor to add one, with a link to the provider's account
page (`OIDC_ACCOUNT_URL`, "Sign-in & security" in the user menu): users set it up themselves. Keycloak's
account page then shows "Back to Lab portal". A new factor counts from the next sign-in, so the overview
offers "Confirm it": one sign-in with it, without signing out.
Admin changes always need a login with a second factor: at most an hour ago (`AUTH_STEP_UP_MAX_AGE`),
and at most 15 minutes since that login or the last admin change (`AUTH_STEP_UP_IDLE`; each change
renews it, like GitHub's "sudo mode"). Otherwise the admin page asks to sign in again.

**An app with its own login** (and its own API keys for scripts) is `access: public`: it handles all
of its access itself. Everything else is behind the lab login, also for scripts.

### Sessions

One sign-in for the whole lab zone (a cookie on `lab.<domain>`, holding a random token; the database
only has its hash). The portal keeps its own sessions, with its own time limits, and checks them with
Keycloak (as the lab's Authentication standard prescribes):

- **Limits:** 30 minutes without use, 24 hours in total (`AUTH_SESSION_IDLE`, `AUTH_SESSION_MAX`):
  OWASP's idle and absolute timeouts, within NIST SP 800-63B-4's limits for logins with a second factor.
- **Per app:** an app can have its own limits in `services.yml` (`session_idle`, `session_max`), e.g.
  a notebook server that computes for hours while the user does nothing. The session then counts for
  that app under its limits; the portal and other apps keep the defaults. Any request counts as activity.
- **The session check** (`OIDC_SESSION_CHECK`, on by default): at sign-in the portal also asks for an
  offline token, which Keycloak lists as a session of the portal (in the user's **Device activity**, and
  for admins on the user's **Sessions** tab). While the session is used, the portal checks that token
  with Keycloak at most every 5 minutes (`OIDC_SESSION_CHECK_INTERVAL`). When Keycloak has ended it, the
  portal session ends too: the user signed out that device (or all devices) in the account console, an
  admin signed out the user or that session, or the user was disabled. The portal also takes over the
  current email address and name (e.g. after a change in the account settings). When Keycloak can't be reached, the session
  stays, and the portal checks again later. The refresh token is only stored in the database (not in
  the daily copy).
- **Sign-out:** in the portal, which also ends the Keycloak session and the portal's offline token (so
  the next sign-in, to any app, asks for the password again). A sign-out in another app doesn't end the
  portal's session: apps don't depend on each other's sign-out. Expired portal sessions are also ended
  in Keycloak (within an hour), so the list there matches.
- **Locking someone out:** removing a member ends their portal sessions at once (and their offline
  tokens). To lock someone out of every app, **disable them in Keycloak**: apps with the session check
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
   - Advanced → Advanced settings: **Client Offline Session Idle** and **Client Offline Session Max**
     at least the portal's longest session (by default 30 minutes and 24 hours; longer if an app in
     `services.yml` has longer `session_idle` or `session_max`). The portal warns in its log when
     Keycloak's limit is shorter.
   - Copy the client secret (Credentials tab).

   The portal needs the claims `email`, `email_verified` and `amr` (with `mfa` after a second factor),
   the scope `offline_access` (optional for the client, which is Keycloak's default) for the session
   check, and the scope `profile` for the name (optional: without one, the portal shows the email
   address).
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

- **Members**: on `https://<LAB_DOMAIN>/admin`, in tabs: approve or reject requests, invite people by
  email address (one, or a pasted list at once, with or without invitation emails), find and remove
  members (search, 50 per page), and the log.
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
  "has database version", the database format changed: see the release notes of that version.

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
npm test            # unit tests: access rules, settings, Caddyfile, users and members, email, backups, development mode
```

**End-to-end test** (`test/e2e`): Keycloak with a minimal realm (`realm.json`: only what the
Authentication standard asks of a provider, not our production realm), a mail catcher, the portal's
Docker image and Caddy, and a browser that goes through login, requests, invitations, access per
service, 2FA, sign-out, the session check (sessions ended in Keycloak end in the portal), the API
bypass and settings reloads. Takes about 3 minutes;
Linux only (it uses Docker's host network), and ports 80, 443, 1025, 3000, 8025 and 8080 on this machine (not on the server).

```bash
cd test/e2e
npm install && npx playwright install chromium   # once
./run.sh
```

Files in `portal/src`:

| file          | what                                                                     |
|---------------|--------------------------------------------------------------------------|
| `server.ts`   | start: settings, Caddyfile, database, OIDC (none in development mode), timers |
| `app.tsx`     | the routes: login, callback, forward auth, sign-out, membership, admin   |
| `authz.ts`    | the access decision per service, and safe return addresses               |
| `oidc.ts`     | OIDC login (PKCE, state, nonce), the session check, sign-out             |
| `settings.ts` | reads and validates services.yml, reloads on change                      |
| `admins.ts`   | the first admin (ADMIN_EMAIL), and admins.yml of v0.1.1 moved once       |
| `caddy.ts`    | the Caddyfile from services.yml                                          |
| `db.ts`       | the SQLite database and its daily copy                                   |
| `mail.ts`     | notifications to admins (throttled, daily reminder), invitations, welcome |
| `views.tsx`   | the pages                                                                |
| `config.ts`   | the settings from the environment                                        |
