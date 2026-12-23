import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { accessRequests, userIdentities, users } from '../../db/schema/index.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';
import type { OidcClaims, OidcProvider } from '../auth/google/provider.js';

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

  it('el registro con contraseña de otro email queda pendiente (aunque ALLOW_SIGNUP=true) y el del owner ya no vale', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/register', headers: headers(), payload: { email: `ana@${domain}`, password: 'contraseña-de-ana' } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: 'pending' });
    expect(res.cookies.find((c) => c.name === 'nysos_rt')).toBeUndefined();
    const again = await app.inject({ method: 'POST', url: '/auth/register', headers: headers(), payload: { email: owner, password: 'otra-contraseña-1' } });
    expect(again.statusCode).toBe(403);
    expect(await db.select().from(users).where(eq(users.email, `ana@${domain}`))).toHaveLength(0);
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
    expect(mine.map((r) => r.method).sort()).toEqual(['google', 'password']);

    // Un usuario normal (Ana, tras aprobarla) no puede.
    const ana = mine.find((r) => r.method === 'password')!;
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${ana.id}/approve`, headers: ownerAuth })).statusCode).toBe(204);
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
    await googleLogin('c-eva', { sub: `eva-${stamp}`, email: `eva@${domain}` });
    const [eva] = await db.select().from(accessRequests).where(eq(accessRequests.key, `google:eva-${stamp}`));
    expect((await app.inject({ method: 'POST', url: `/account/access-requests/${eva!.id}/reject`, headers: ownerAuth })).statusCode).toBe(204);
    const res = await googleLogin('c-eva-2', { sub: `eva-${stamp}`, email: `eva@${domain}` });
    expect(res.headers.location).toBe('https://nysos.test/?auth_error=google_rejected');
    const all = (await app.inject({ method: 'GET', url: '/account/access-requests?status=all', headers: ownerAuth })).json<{ id: string; status: string }[]>();
    expect(all.find((r) => r.id === eva!.id)?.status).toBe('rejected');
    const pending = (await app.inject({ method: 'GET', url: '/account/access-requests', headers: ownerAuth })).json<{ id: string }[]>();
    expect(pending.map((r) => r.id)).not.toContain(eva!.id);
    await db.delete(accessRequests).where(inArray(accessRequests.id, [eva!.id]));
  });
});
