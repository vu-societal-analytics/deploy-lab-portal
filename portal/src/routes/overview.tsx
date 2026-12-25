/** @jsxImportSource hono/jsx */
// The overview of the services, the way into the lab (membership requests), and why a service refused someone.
import { Hono } from 'hono';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { idOf, now, type Portal } from '../context.js';
import type { SessionRow } from '../db.js';
import { ICON, ICON_MAX_BYTES } from '../settings.js';
import { Message } from '../views/layout.js';
import { MembershipBox, Overview, SignInBox, Unavailable } from '../views/overview.js';
import { profileField } from './account.js';

/** After a rejected request, the next one can be made after this long */
const REQUEST_AGAIN_AFTER = 7 * 24 * 3600;

export function overviewRoutes(portal: Portal) {
  const { db, settings, mail, url, loginUrl, session, isAdmin, kind, verified, serviceName, view } = portal;
  const app = new Hono();

  const rejectedLately = (s: SessionRow) => {
    const last = db.lastRequestOf(idOf(s));
    return last?.status === 'rejected' && now() - (last.decided_at ?? 0) < REQUEST_AGAIN_AFTER ? last : undefined;
  };

  /** The overview, for everyone: also before signing in, with what is needed for each service */
  function overview(s: SessionRow | null, wanted?: string) {
    const visitor = { signedIn: !!s, kind: s ? kind(s) : null };
    const services = settings.services.filter((sv) => sv.show && (sv.access !== 'admins' || (s && isAdmin(s))));
    const links = settings.links.filter((l) => l.show === 'everyone' || visitor.kind);
    const user = s ? db.getUser(idOf(s)) : undefined;
    const last = s && !visitor.kind ? db.lastRequestOf(idOf(s)) : undefined;
    return (
      <Overview ctx={view(s)} services={services} links={links} visitor={visitor} adviseMfa={!!s && !!visitor.kind && !s.has_mfa && !user?.mfa_advice_off}>
        {!s && <SignInBox ctx={view()} />}
        {s && !visitor.kind && (
          <MembershipBox
            ctx={view(s)}
            verified={verified(s)}
            pending={last?.status === 'pending' ? last : undefined}
            rejected={rejectedLately(s)}
            serviceName={wanted}
            endedAt={db.placeOf(idOf(s))?.ends_at ?? undefined}
            name={user?.name ?? ''}
            institution={user?.institution ?? ''}
            department={user?.department ?? ''}
          />
        )}
      </Overview>
    );
  }

  app.get('/', async (c) => c.html(overview(await session(c))));

  // Why a service refused: not in the lab (request membership), for lab members, or for admins
  app.get('/access', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(url('/')), 302);
    const service = settings.services.find((sv) => sv.id === c.req.query('service'));
    const name = serviceName(service, s) ?? 'This service';
    if (!kind(s)) return c.html(overview(s, name), 403);
    return c.html(
      <Message ctx={view(s)} title="No access">
        <p>{name} is only for {service?.access === 'members' ? 'lab members. Need it for your work? Contact a lab admin.' : 'lab admins.'}</p>
        <p><a href="/">To the lab services</a></p>
      </Message>,
      403,
    );
  });

  // A service that isn't running (Caddy sends browsers here when it can't connect to it)
  app.get('/unavailable', async (c) => {
    const service = settings.services.find((sv) => sv.id === c.req.query('service'));
    const s = await session(c);
    return c.html(
      <Unavailable ctx={view(s)} serviceName={serviceName(service, s) ?? 'This service'} url={service ? `https://${service.host}/` : undefined} />,
      503,
    );
  });

  // ---- Membership requests
  app.post('/request', async (c) => {
    const s = await session(c);
    if (!s) return c.redirect(loginUrl(url('/')), 302);
    const id = idOf(s);
    if (!verified(s) || kind(s) || db.lastRequestOf(id)?.status === 'pending' || rejectedLately(s)) return c.redirect('/', 302);
    const body = await c.req.parseBody();
    const name = String(body.name ?? '').trim().slice(0, 200);
    const message = String(body.message ?? '').trim().slice(0, 2000);
    if (!name) return c.redirect('/', 302);
    db.transaction(() => {
      db.setUserName(id, name, true);
      db.setProfile(id, { institution: profileField(body.institution), department: profileField(body.department) });
      db.addRequest(id, name, message);
      db.log(s.email, 'requested membership', s.email);
    });
    await mail.requestReceived();
    return c.redirect('/', 302);
  });

  // Icons for the cards, from config/icons/ (files the admins put there: served as images, never run)
  app.get('/icons/:file', (c) => {
    const file = c.req.param('file');
    if (!ICON.test(file)) return c.notFound();
    const path = join(settings.iconsDir, file);
    let data: Buffer;
    try {
      if (statSync(path).size > ICON_MAX_BYTES) return c.notFound();
      data = readFileSync(path);
    } catch {
      return c.notFound();
    }
    const ext = file.slice(file.lastIndexOf('.') + 1);
    const type = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }[ext]!;
    return c.body(new Uint8Array(data), 200, {
      'Content-Type': type,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      // An SVG opened on its own can't run scripts on the portal's address
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    });
  });

  return app;
}
