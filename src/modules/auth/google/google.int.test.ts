import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../../db/client.js';
import { userIdentities, users } from '../../../db/schema/index.js';
import { buildServer } from '../../../server.js';
import { hashPassword } from '../service.js';
import type { Env } from '../../../config.js';
import type { OidcClaims, OidcProvider } from './provider.js';

const url = process.env.DATABASE_URL;

/** Google falso: cada código vale una sola vez (como el real) y devuelve los claims que le asigne el test. */
function fakeGoogle() {
  const codes = new Map<string, OidcClaims>();
  const seen = { nonce: '', challenge: '', redirectUri: '' };
  const provider: OidcProvider = {
    async authorizationUrl({ state, nonce, codeChallenge, redirectUri }) {
      Object.assign(seen, { nonce, challenge: codeChallenge, redirectUri });
      const u = new URL('https://accounts.google.test/o/oauth2/v2/auth');
      u.searchParams.set('state', state);
      return u;
    },
    async exchange({ callbackUrl, nonce }) {
      const code = callbackUrl.searchParams.get('code')!;
      const claims = codes.get(code);
      if (!claims || nonce !== seen.nonce) throw new Error('invalid_grant');
      codes.delete(code);
      return claims;
    },
  };
  return { provider, codes, seen };
}

describe.skipIf(!url)('inicio de sesión con Google', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  const google = fakeGoogle();
  let app: FastifyInstance;
  const stamp = Date.now();
  const gmail = `jorge.${stamp}@gmail.com`;
  const password = 'contraseña-larga-1';
  let userId = '';
  let ip = 0;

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
    ALLOW_SIGNUP: false,
    GARMIN_MIN_SYNC_HOURS: 3,
    GOOGLE_CLIENT_ID: 'test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'test-only-secret',
  } satisfies Env;

  const headers = () => ({ 'x-forwarded-for': `10.1.0.${++ip}` });
  /** Inicia el flujo y devuelve la cookie del flujo y el state que Google devolvería. */
  const start = async (query = '', cookies: Record<string, string> = {}) => {
    const res = await app.inject({ method: 'GET', url: `/auth/google/start${query}`, headers: headers(), cookies });
    expect(res.statusCode).toBe(303);
    const flow = res.cookies.find((c) => c.name === 'nysos_oidc');
    return { res, flow, state: flow ? new URL(res.headers.location!).searchParams.get('state')! : '' };
  };
  const callback = (flowCookie: string | undefined, params: Record<string, string>, extra: Record<string, string> = {}) =>
    app.inject({
      method: 'GET',
      url: `/auth/google/callback?${new URLSearchParams(params)}`,
      headers: { ...headers(), ...extra, ...(flowCookie ? { cookie: `nysos_oidc=${flowCookie}` } : {}) },
    });
  const login = async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/login', headers: headers(), payload: { email: gmail, password } });
    return { token: res.json<{ accessToken: string }>().accessToken, rt: res.cookies.find((c) => c.name === 'nysos_rt')!.value };
  };

  beforeAll(async () => {
    app = await buildServer(env, db, { googleProvider: google.provider });
    const [u] = await db.insert(users).values({ email: gmail, passwordHash: await hashPassword(password) }).returning();
    userId = u!.id;
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.id, userId));
    await app?.close();
    await pool.end();
  });

  it('anuncia el proveedor y redirige a Google con PKCE S256, state y nonce', async () => {
    expect((await app.inject({ method: 'GET', url: '/auth/providers' })).json()).toEqual({ google: true });
    const { res, flow, state } = await start();
    expect(res.headers.location).toMatch(/^https:\/\/accounts\.google\.test\//);
    expect(state.length).toBeGreaterThan(20);
    expect(google.seen.challenge).toMatch(/^[\w-]{43}$/);
    expect(google.seen.redirectUri).toBe('https://nysos.test/api/auth/google/callback');
    expect(flow).toMatchObject({ httpOnly: true, sameSite: 'Lax' });
  });

  it('rechaza un state que no coincide, sin cookie de flujo o cancelado', async () => {
    const { flow } = await start();
    google.codes.set('c-state', { sub: 's-x', email: gmail, email_verified: true });
    const bad = await callback(flow!.value, { code: 'c-state', state: 'otro' });
    expect(bad.headers.location).toBe('https://nysos.test/?auth_error=google_expired');
    expect((await callback(undefined, { code: 'c-state', state: 'x' })).headers.location).toContain('google_expired');
    const { flow: f2, state } = await start();
    expect((await callback(f2!.value, { error: 'access_denied', state })).headers.location).toContain('google_cancelled');
  });

  it('una cuenta de Google desconocida con email no autoritativo no entra', async () => {
    const { flow, state } = await start();
    google.codes.set('c-other', { sub: `other-${stamp}`, email: `x-${stamp}@example.com`, email_verified: true });
    const res = await callback(flow!.value, { code: 'c-other', state });
    expect(res.headers.location).toBe('https://nysos.test/?auth_error=google_not_linked');
    expect(res.cookies.find((c) => c.name === 'nysos_rt')).toBeUndefined();
  });

  it('Gmail verificado igual al del usuario: vincula, abre sesión y el refresh funciona; el callback repetido (iOS) también', async () => {
    const { flow, state } = await start();
    google.codes.set('c-gmail', { sub: `sub-${stamp}`, email: gmail.toUpperCase(), email_verified: true });
    const res = await callback(flow!.value, { code: 'c-gmail', state }, { 'user-agent': 'iPhone' });
    expect(res.statusCode).toBe(303);
    expect(res.headers.location).toBe('https://nysos.test/');
    const rt = res.cookies.find((c) => c.name === 'nysos_rt')!;
    expect(rt).toMatchObject({ httpOnly: true, sameSite: 'Strict' });

    const refreshed = await app.inject({ method: 'POST', url: '/auth/refresh', cookies: { nysos_rt: rt.value } });
    expect(refreshed.statusCode).toBe(200);

    const replay = await callback(flow!.value, { code: 'c-gmail', state });
    expect(replay.headers.location).toBe('https://nysos.test/');
    expect(replay.cookies.find((c) => c.name === 'nysos_rt')!.value).not.toBe(rt.value);

    const [identity] = await db.select().from(userIdentities).where(eq(userIdentities.userId, userId));
    expect(identity).toMatchObject({ provider: 'google', subject: `sub-${stamp}` });
  });

  it('Ajustes: estado, vincular otra cuenta con ticket, impedir duplicados y desvincular', async () => {
    const { token, rt } = await login();
    const auth = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: '/auth/google/identity', headers: auth })).json()).toEqual({ linked: true, email: gmail });

    const { url: linkUrl } = (await app.inject({ method: 'POST', url: '/auth/google/link', headers: auth })).json<{ url: string }>();
    expect(linkUrl).toMatch(/^\/api\/auth\/google\/start\?ticket=/);
    const { flow, state } = await start(linkUrl.replace('/api/auth/google/start', ''), { nysos_rt: rt });
    google.codes.set('c-link', { sub: `work-${stamp}`, email: `jorge@empresa-${stamp}.test`, email_verified: false });
    const linked = await callback(flow!.value, { code: 'c-link', state });
    expect(linked.headers.location).toBe('https://nysos.test/cuenta?google=linked');
    expect(linked.cookies.find((c) => c.name === 'nysos_rt')).toBeUndefined();

    // Con la cuenta vinculada se entra aunque Google no sea autoritativo para su email.
    const { flow: f2, state: s2 } = await start();
    google.codes.set('c-work', { sub: `work-${stamp}`, email: `jorge@empresa-${stamp}.test` });
    expect((await callback(f2!.value, { code: 'c-work', state: s2 })).headers.location).toBe('https://nysos.test/');

    // La cuenta anterior ya no está vinculada (una por usuario).
    const { flow: f3, state: s3 } = await start();
    google.codes.set('c-old', { sub: `sub-${stamp}`, email: `otra-${stamp}@example.com`, email_verified: true });
    expect((await callback(f3!.value, { code: 'c-old', state: s3 })).headers.location).toContain('google_not_linked');

    const del = await app.inject({ method: 'DELETE', url: '/auth/google/identity', headers: auth });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/auth/google/identity', headers: auth })).json()).toEqual({ linked: false, email: null });
  });

  it('un ticket de vinculación caducado o manipulado vuelve a Ajustes con error', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/google/start?ticket=basura', headers: headers() });
    expect(res.headers.location).toBe('https://nysos.test/cuenta?google=expired');
  });

  it('sin GOOGLE_CLIENT_ID el proveedor no se anuncia ni hay rutas', async () => {
    const off = await buildServer({ ...env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined }, db);
    expect((await off.inject({ method: 'GET', url: '/auth/providers' })).json()).toEqual({ google: false });
    expect((await off.inject({ method: 'GET', url: '/auth/google/start' })).statusCode).toBe(404);
    await off.close();
  });
});
