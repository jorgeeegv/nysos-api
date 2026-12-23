import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { accessRequests, pushSubscriptions, userIdentities, users } from '../../db/schema/index.js';
import { hashPassword } from '../auth/service.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';
import type { OidcClaims, OidcProvider } from '../auth/google/provider.js';

const sendNotification = vi.hoisted(() => vi.fn<(target: unknown, body: string, options: { TTL: number }) => Promise<{ statusCode: number }>>(async () => ({ statusCode: 201 })));
vi.mock('web-push', async (original) => ({ ...(await original<typeof import('web-push')>()), sendNotification }));

const url = process.env.DATABASE_URL;

describe.skipIf(!url)('alta restringida a OWNER_EMAIL y solicitudes de acceso', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  // Aleatorio: la limpieza borra con LIKE y otro fichero en paralelo puede usar el mismo Date.now().
  const stamp = randomUUID();
  const owner = `owner.${stamp}@gmail.com`;
  const domain = `acc-${stamp}.test`;
  const codes = new Map<string, OidcClaims>();
  const provider: OidcProvider = {
    authorizationUrl: async ({ state }) => new URL(`https://accounts.google.test/?state=${state}`),
    exchange: async ({ callbackUrl }) => {
      const claims = codes.get(callbackUrl.searchParams.get('code')!);
      if (!claims) throw new Error('invalid_grant');
      return claims;
    },
  };
  let ip = 0;
  const headers = (extra: Record<string, string> = {}) => ({ 'x-forwarded-for': `10.2.${Math.floor(++ip / 200)}.${ip % 200}`, ...extra });

  const googleLogin = async (code: string, claims: OidcClaims) => {
    codes.set(code, claims);
    const start = await app.inject({ method: 'GET', url: '/auth/google/start', headers: headers() });
    const flow = start.cookies.find((c) => c.name === 'nysos_oidc')!.value;
    const state = new URL(start.headers.location!).searchParams.get('state')!;
    return app.inject({ method: 'GET', url: `/auth/google/callback?code=${code}&state=${state}`, headers: headers({ cookie: `nysos_oidc=${flow}`, 'user-agent': 'iPhone' }) });
  };
  const bearer = (res: { cookies: { name: string; value: string }[] }) =>
    app
      .inject({ method: 'POST', url: '/auth/refresh', cookies: { nysos_rt: res.cookies.find((c) => c.name === 'nysos_rt')!.value } })
      .then((r) => ({ authorization: `Bearer ${r.json<{ accessToken: string }>().accessToken}` }));

  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: url!,
      ENCRYPTION_KEY: '0'.repeat(64),
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'https://nysos.test',
      RP_ID: 'nysos.test',
      RP_NAME: 'Cultus',
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: true,
      GARMIN_MIN_SYNC_HOURS: 3,
      GOOGLE_CLIENT_ID: 'test.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'test-only-secret',
      OWNER_EMAIL: owner.toUpperCase(),
      VAPID_PUBLIC_KEY: 'test-public',
      VAPID_PRIVATE_KEY: 'test-private',
    } satisfies Env;
    app = await buildServer(env, db, { googleProvider: provider });
  });

  afterAll(async () => {
    await db.delete(accessRequests).where(like(accessRequests.email, `%${stamp}%`));
    await db.delete(users).where(like(users.email, `%${stamp}%`));
    await app?.close();
    await pool.end();
  });

  let ownerAuth: { authorization: string };

  it('el administrador se da de alta con Google (sin contraseña) y es admin', async () => {
    const res = await googleLogin('c-owner', { sub: `owner-${stamp}`, email: owner, email_verified: true });
    expect(res.headers.location).toBe('https://nysos.test/');
    ownerAuth = await bearer(res);
    // El administrador no puede borrar su cuenta: nadie podría aprobar accesos.
    expect((await app.inject({ method: 'DELETE', url: '/account', headers: ownerAuth, payload: {} })).statusCode).toBe(409);
    const me = (await app.inject({ method: 'GET', url: '/account/', headers: ownerAuth })).json();
    expect(me).toMatchObject({ email: owner, isAdmin: true, hasPassword: false });
    // Sin contraseña puede poner la primera sin la actual.
    const pw = await app.inject({ method: 'PUT', url: '/account/password', headers: ownerAuth, payload: { currentPassword: 'x', newPassword: 'contraseña-larga-1' } });
    expect(pw.statusCode).toBe(204);
  });

  it('con contraseña no se crean usuarios ni solicitudes, y una solicitud antigua así no se ve ni se aprueba', async () => {
    for (const email of [`ana@${domain}`, owner])
      expect((await app.inject({ method: 'POST', url: '/auth/register', headers: headers(), payload: { email, password: 'contraseña-de-ana' } })).statusCode).toBe(403);
    expect(await db.select().from(accessRequests).where(eq(accessRequests.email, `ana@${domain}`))).toHaveLength(0);
    const [old] = await db
      .insert(accessRequests)
      .values({ key: `password:old@${domain}`, method: 'password', email: `old@${domain}`, passwordHash: 'x' })
      .returning({ id: accessRequests.id });
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${old!.id}/approve`, headers: ownerAuth })).statusCode).toBe(404);
    // Un usuario normal con contraseña para los casos siguientes.
    await db.insert(users).values({ email: `ana@${domain}`, passwordHash: await hashPassword('contraseña-de-ana') });
  });

  it('Google de un desconocido: solicitud pendiente, sin sesión; repetir no duplica', async () => {
    const first = await googleLogin('c-luis', { sub: `luis-${stamp}`, email: `luis.${stamp}@gmail.com`, email_verified: true });
    expect(first.headers.location).toBe('https://nysos.test/?auth_error=google_pending');
    expect(first.cookies.find((c) => c.name === 'nysos_rt')).toBeUndefined();
    await googleLogin('c-luis-2', { sub: `luis-${stamp}`, email: `luis.${stamp}@gmail.com`, email_verified: true });
    const rows = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:luis-${stamp}`));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending', attempts: 2, userAgent: 'iPhone' });
  });

  it('solo el admin ve y decide las solicitudes', async () => {
    const list = await app.inject({ method: 'GET', url: '/account/access-requests', headers: ownerAuth });
    expect(list.statusCode).toBe(200);
    const mine = list.json<{ id: string; email: string; method: string }[]>().filter((r) => r.email.includes(String(stamp)));
    expect(mine.map((r) => r.method).sort()).toEqual(['google']);

    // Un usuario normal no puede.
    const login = await app.inject({ method: 'POST', url: '/auth/login', headers: headers(), payload: { email: `ana@${domain}`, password: 'contraseña-de-ana' } });
    expect(login.statusCode).toBe(200);
    const anaAuth = { authorization: `Bearer ${login.json<{ accessToken: string }>().accessToken}` };
    expect((await app.inject({ method: 'GET', url: '/account/access-requests', headers: anaAuth })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/account/', headers: anaAuth })).json()).toMatchObject({ isAdmin: false, hasPassword: true });
    // Ni haciéndose con el email del administrador (solo podría el primer usuario de la instalación).
    const steal = await app.inject({ method: 'PATCH', url: '/account/', headers: anaAuth, payload: { email: owner, currentPassword: 'contraseña-de-ana' } });
    expect(steal.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: '/account/access-requests' })).statusCode).toBe(401);
  });

  it('aprobar una solicitud de Google crea el usuario vinculado y ya puede entrar', async () => {
    const [luis] = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:luis-${stamp}`));
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${luis!.id}/approve`, headers: ownerAuth })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${luis!.id}/approve`, headers: ownerAuth })).statusCode).toBe(404);
    const res = await googleLogin('c-luis-3', { sub: `luis-${stamp}`, email: `luis.${stamp}@gmail.com`, email_verified: true });
    expect(res.headers.location).toBe('https://nysos.test/');
    const [u] = await db.select().from(users).where(eq(users.email, `luis.${stamp}@gmail.com`));
    expect(u!.passwordHash).toBeNull();
    expect(await db.select().from(userIdentities).where(eq(userIdentities.userId, u!.id))).toHaveLength(1);
  });

  it('rechazar: el siguiente intento ve «denegado» y no reabre la solicitud', async () => {
    await googleLogin('c-eva', { sub: `eva-${stamp}`, email: `eva@${domain}`, email_verified: true });
    const [eva] = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:eva-${stamp}`));
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${eva!.id}/reject`, headers: ownerAuth })).statusCode).toBe(204);
    const res = await googleLogin('c-eva-2', { sub: `eva-${stamp}`, email: `eva@${domain}`, email_verified: true });
    expect(res.headers.location).toBe('https://nysos.test/?auth_error=google_rejected');
    const all = (await app.inject({ method: 'GET', url: '/account/access-requests?status=all', headers: ownerAuth })).json<{ id: string; status: string }[]>();
    expect(all.find((r) => r.id === eva!.id)?.status).toBe('rejected');
    const pending = (await app.inject({ method: 'GET', url: '/account/access-requests', headers: ownerAuth })).json<{ id: string }[]>();
    expect(pending.map((r) => r.id)).not.toContain(eva!.id);
    // Una denegada se puede permitir después.
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${eva!.id}/approve`, headers: ownerAuth })).statusCode).toBe(204);
    const back = await googleLogin('c-eva-3', { sub: `eva-${stamp}`, email: `eva@${domain}`, email_verified: true });
    expect(back.headers.location).toBe('https://nysos.test/');
    await db.delete(accessRequests).where(inArray(accessRequests.id, [eva!.id]));
  });

  it('avisa al administrador una vez por solicitud, y otra si quien tuvo acceso lo vuelve a pedir', async () => {
    const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.email, owner));
    await db.insert(pushSubscriptions).values({ userId: admin!.id, endpoint: `https://web.push.apple.com/${stamp}`, p256dh: 'p', auth: 'a' });
    sendNotification.mockClear();
    const claims = { sub: `noa-${stamp}`, email: `noa.${stamp}@gmail.com`, email_verified: true };
    await googleLogin('c-noa', claims);
    await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledTimes(1));
    const [, body, options] = sendNotification.mock.calls[0]!;
    const { notification } = JSON.parse(body) as { notification: { body: string; navigate: string } };
    expect(notification.body).toContain(claims.email);
    expect(notification.navigate).toBe('https://nysos.test/cuenta#solicitudes');
    expect(options.TTL).toBe(24 * 3600);
    await googleLogin('c-noa-2', claims);

    const [noa] = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:${claims.sub}`));
    await app.inject({ method: 'POST', url: `/account/access-requests/${noa!.id}/approve`, headers: ownerAuth });
    await db.delete(users).where(eq(users.email, claims.email));
    expect((await googleLogin('c-noa-3', claims)).headers.location).toContain('google_pending');
    // Dos en total: el segundo intento (aún pendiente) no avisó.
    await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledTimes(2));
  });

  it('una cuenta de Google con el email de otro usuario, o sin verificar, no puede pedir acceso', async () => {
    for (const [code, claims] of [
      ['c-fake-ana', { sub: `fake-ana-${stamp}`, email: `ana@${domain}`, email_verified: true }],
      ['c-fake-owner', { sub: `fake-owner-${stamp}`, email: owner, email_verified: false }],
      ['c-unverified', { sub: `unverified-${stamp}`, email: `leo@${domain}`, email_verified: false }],
    ] as const) {
      expect((await googleLogin(code, claims)).headers.location).toBe('https://nysos.test/?auth_error=google_not_linked');
      expect(await db.select().from(accessRequests).where(eq(accessRequests.key, `google:${claims.sub}`))).toHaveLength(0);
    }
    // Una solicitud anterior a que existiera el usuario tampoco da acceso a su cuenta.
    const [old] = await db
      .insert(accessRequests)
      .values({ key: `google:old-${stamp}`, method: 'google', email: `ana@${domain}`, subject: `old-${stamp}` })
      .returning({ id: accessRequests.id });
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${old!.id}/approve`, headers: ownerAuth })).statusCode).toBe(409);
    expect(await db.select().from(userIdentities).where(eq(userIdentities.subject, `old-${stamp}`))).toHaveLength(0);
  });

  it('una solicitud pendiente no da acceso a ningún recurso', async () => {
    const res = await googleLogin('c-sara', { sub: `sara-${stamp}`, email: `sara.${stamp}@gmail.com`, email_verified: true });
    expect(res.headers.location).toBe('https://nysos.test/?auth_error=google_pending');
    expect(await db.select().from(users).where(eq(users.email, `sara.${stamp}@gmail.com`))).toHaveLength(0);
    expect((await app.inject({ method: 'POST', url: '/auth/refresh' })).statusCode).toBe(401);
    for (const path of ['/account/', '/account/layout', '/finance/accounts', '/goals/', '/integrations/garmin', '/reminders/supplements']) {
      expect((await app.inject({ method: 'GET', url: path })).statusCode, path).toBe(401);
    }
  });

  const post = (path: string, headers: { authorization: string }) => app.inject({ method: 'POST', url: path, headers });
  const usersOf = async () =>
    (await app.inject({ method: 'GET', url: '/account/users', headers: ownerAuth })).json<{ id: string; email: string; blockedAt: string | null; lastSeenAt: string | null }[]>();

  it('bloquear una solicitud: no puede volver a pedir ni se puede permitir hasta desbloquearla', async () => {
    const claims = { sub: `teo-${stamp}`, email: `teo.${stamp}@gmail.com`, email_verified: true };
    await googleLogin('c-teo', claims);
    const [teo] = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:${claims.sub}`));
    const base = `/account/access-requests/${teo!.id}`;
    expect((await post(`${base}/reject`, ownerAuth)).statusCode).toBe(204);
    expect((await post(`${base}/block`, ownerAuth)).statusCode).toBe(204);
    expect((await googleLogin('c-teo-2', claims)).headers.location).toBe('https://nysos.test/?auth_error=google_blocked');
    expect((await post(`${base}/approve`, ownerAuth)).statusCode).toBe(404);
    expect((await post(`${base}/unblock`, ownerAuth)).statusCode).toBe(204);
    expect((await post(`${base}/approve`, ownerAuth)).statusCode).toBe(204);
    expect((await googleLogin('c-teo-3', claims)).headers.location).toBe('https://nysos.test/');
  });

  it('bloquear un usuario corta al momento sesión, renovación, Google, contraseña y Atajos; desbloquear lo devuelve', async () => {
    const claims = { sub: `teo-${stamp}`, email: `teo.${stamp}@gmail.com`, email_verified: true };
    const session = await googleLogin('c-teo-4', claims);
    const auth = await bearer(session);
    // La cookie que queda en el dispositivo tras renovar.
    const rt = (await googleLogin('c-teo-5', claims)).cookies.find((c) => c.name === 'nysos_rt')!.value;
    const { token } = (await app.inject({ method: 'POST', url: '/finance/ingest-token', headers: auth, payload: {} })).json<{ token: string }>();
    const ingest = () => app.inject({ method: 'POST', url: '/finance/ingest', headers: headers({ authorization: `Bearer ${token}` }), payload: { amount: '1,00 €', merchant: 'Prueba' } });
    expect(token).toBeTruthy();
    const withToken = (await ingest()).statusCode;
    expect(withToken).not.toBe(401);

    const teo = (await usersOf()).find((u) => u.email === claims.email)!;
    expect(teo).toMatchObject({ blockedAt: null });
    expect(teo.lastSeenAt).not.toBeNull();
    await db.update(users).set({ passwordHash: await hashPassword('contraseña-de-teo') }).where(eq(users.id, teo.id));
    const login = () => app.inject({ method: 'POST', url: '/auth/login', headers: headers(), payload: { email: claims.email, password: 'contraseña-de-teo' } });

    expect((await post(`/account/users/${teo.id}/block`, ownerAuth)).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/account/', headers: auth })).statusCode).toBe(401);
    const refresh = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { nysos_rt: rt } });
    expect([refresh.statusCode, refresh.json()]).toEqual([401, { error: 'blocked' }]);
    expect((await googleLogin('c-teo-6', claims)).headers.location).toBe('https://nysos.test/?auth_error=google_blocked');
    expect((await login()).statusCode).toBe(403);
    expect((await ingest()).statusCode).toBe(401);
    expect((await usersOf()).find((u) => u.id === teo.id)!.blockedAt).not.toBeNull();

    expect((await post(`/account/users/${teo.id}/unblock`, ownerAuth)).statusCode).toBe(204);
    expect((await login()).statusCode).toBe(200);
    expect((await ingest()).statusCode).toBe(withToken);
  });

  it('eliminar un usuario borra su cuenta; si estaba bloqueado, sigue bloqueado', async () => {
    const claims = { sub: `teo-${stamp}`, email: `teo.${stamp}@gmail.com`, email_verified: true };
    const remove = (id: string, auth = ownerAuth) => app.inject({ method: 'DELETE', url: `/account/users/${id}`, headers: auth });
    const teo = (await usersOf()).find((u) => u.email === claims.email)!;
    expect((await remove(teo.id)).statusCode).toBe(204);
    expect((await remove(teo.id)).statusCode).toBe(404);
    // Sin bloqueo puede volver a pedir acceso.
    expect((await googleLogin('c-teo-7', claims)).headers.location).toContain('google_pending');

    const [req] = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:${claims.sub}`));
    await post(`/account/access-requests/${req!.id}/approve`, ownerAuth);
    const again = (await usersOf()).find((u) => u.email === claims.email)!;
    await post(`/account/users/${again.id}/block`, ownerAuth);
    expect((await remove(again.id)).statusCode).toBe(204);
    expect((await googleLogin('c-teo-8', claims)).headers.location).toContain('google_blocked');
  });

  it('solo el administrador gestiona usuarios, y no puede bloquearse ni eliminarse', async () => {
    const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.email, owner));
    expect((await usersOf()).some((u) => u.email === owner)).toBe(false);
    expect((await post(`/account/users/${admin!.id}/block`, ownerAuth)).statusCode).toBe(409);
    expect((await app.inject({ method: 'DELETE', url: `/account/users/${admin!.id}`, headers: ownerAuth })).statusCode).toBe(409);
    const login = await app.inject({ method: 'POST', url: '/auth/login', headers: headers(), payload: { email: `ana@${domain}`, password: 'contraseña-de-ana' } });
    const ana = { authorization: `Bearer ${login.json<{ accessToken: string }>().accessToken}` };
    expect((await app.inject({ method: 'GET', url: '/account/users', headers: ana })).statusCode).toBe(403);
    expect((await post(`/account/users/${admin!.id}/block`, ana)).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/account/users/${admin!.id}`, headers: ana })).statusCode).toBe(403);
  });
});
