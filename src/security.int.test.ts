import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from './db/client.js';
import { accessRequests, pushSubscriptions, userIdentities, users } from './db/schema/index.js';
import { hashPassword } from './modules/auth/service.js';
import type { OidcClaims, OidcProvider } from './modules/auth/google/provider.js';
import { buildServer } from './server.js';
import type { Env } from './config.js';

const pushed: string[] = [];
vi.mock('web-push', async (original) => ({
  ...(await original<typeof import('web-push')>()),
  sendNotification: vi.fn(async (sub: { endpoint: string }) => {
    pushed.push(sub.endpoint);
    return { statusCode: 201, body: '', headers: {} };
  }),
}));

const url = process.env.DATABASE_URL;

/** Regresiones de la revisión OWASP: cada caso era explotable antes de corregirlo. */
describe.skipIf(!url)('seguridad (OWASP)', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  const stamp = randomUUID();
  const owner = `owner.${stamp}@gmail.com`;
  const mail = (name: string) => `${name}.${stamp}@gmail.com`;
  const password = 'contraseña-larga-1';
  let app: FastifyInstance;
  let secure: FastifyInstance;
  const codes = new Map<string, OidcClaims>();
  const provider: OidcProvider = {
    authorizationUrl: async ({ state }) => new URL(`https://accounts.google.test/?state=${state}`),
    exchange: async ({ callbackUrl }) => codes.get(callbackUrl.searchParams.get('code')!)!,
  };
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
    OWNER_EMAIL: owner,
    VAPID_PUBLIC_KEY: 'p'.repeat(87),
    VAPID_PRIVATE_KEY: 'k'.repeat(43),
  } satisfies Env;

  let ip = 0;
  const from = () => ({ 'x-forwarded-for': `10.9.${Math.floor(++ip / 200)}.${ip % 200}` });
  const addUser = async (email: string) => (await db.insert(users).values({ email, passwordHash: await hashPassword(password) }).returning())[0]!;
  const login = async (email: string) => {
    const res = await app.inject({ method: 'POST', url: '/auth/login', headers: from(), payload: { email, password } });
    expect(res.statusCode).toBe(200);
    return { auth: { authorization: `Bearer ${res.json<{ accessToken: string }>().accessToken}` }, rt: res.cookies.find((c) => c.name === 'nysos_rt')!.value };
  };
  const google = async (code: string, claims: OidcClaims, start = '/auth/google/start', cookies: Record<string, string> = {}) => {
    codes.set(code, claims);
    const s = await app.inject({ method: 'GET', url: start, headers: from(), cookies });
    const flow = s.cookies.find((c) => c.name === 'nysos_oidc')?.value;
    if (!flow) return s;
    const state = new URL(s.headers.location!).searchParams.get('state')!;
    return app.inject({ method: 'GET', url: `/auth/google/callback?code=${code}&state=${state}`, headers: from(), cookies: { nysos_oidc: flow } });
  };

  beforeAll(async () => {
    app = await buildServer(env, db, { googleProvider: provider });
    secure = await buildServer({ ...env, NODE_ENV: 'production' }, db, { googleProvider: provider });
    await addUser(mail('ana'));
  });
  afterAll(async () => {
    await db.delete(accessRequests).where(like(accessRequests.email, `%${stamp}%`));
    await db.delete(users).where(like(users.email, `%${stamp}%`));
    await app?.close();
    await secure?.close();
    await pool.end();
  });

  describe('altas', () => {
    it('nadie se hace administrador registrando el email del dueño con contraseña', async () => {
      const res = await app.inject({ method: 'POST', url: '/auth/register', headers: from(), payload: { email: owner, password } });
      expect(res.statusCode).toBe(403);
      expect(await db.select().from(users).where(eq(users.email, owner))).toHaveLength(0);
    });

    it('no se puede pedir acceso con contraseña y un email sin verificar', async () => {
      const res = await app.inject({ method: 'POST', url: '/auth/register', headers: from(), payload: { email: mail('victima'), password } });
      expect(res.statusCode).toBe(403);
      expect(await db.select().from(accessRequests).where(eq(accessRequests.email, mail('victima')))).toHaveLength(0);
    });

    it('Google sin email verificado no crea solicitud', async () => {
      const res = await google('c-unverified', { sub: `unv-${stamp}`, email: mail('falso'), email_verified: false });
      expect(res.headers.location).toContain('google_not_linked');
      expect(await db.select().from(accessRequests).where(eq(accessRequests.email, mail('falso')))).toHaveLength(0);
    });

    it('Google no se vincula solo a un usuario cuyo email no está verificado (puede haberlo escrito otro)', async () => {
      const res = await google('c-ana', { sub: `ana-${stamp}`, email: mail('ana'), email_verified: true });
      expect(res.headers.location).toContain('google_not_linked');
      expect(res.cookies.find((c) => c.name === 'nysos_rt')).toBeUndefined();
    });

    it('aprobar una solicitud nunca la une a un usuario que ya tiene ese email', async () => {
      await google('c-owner', { sub: `owner-${stamp}`, email: owner, email_verified: true });
      await google('c-leo', { sub: `leo-${stamp}`, email: mail('leo'), email_verified: true });
      const [request] = await db.select().from(accessRequests).where(eq(accessRequests.email, mail('leo')));
      const squatter = await addUser(mail('leo'));
      await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.email, owner));
      const { auth } = await login(owner);
      const res = await app.inject({ method: 'POST', url: `/account/access-requests/${request!.id}/approve`, headers: auth });
      expect(res.statusCode).toBe(409);
      expect(await db.select().from(userIdentities).where(eq(userIdentities.userId, squatter.id))).toHaveLength(0);
    });
  });

  it('un enlace de vinculación ajeno no une el Google de la víctima a la cuenta del atacante', async () => {
    const attacker = await login(mail('ana'));
    const { url: link } = (await app.inject({ method: 'POST', url: '/auth/google/link', headers: attacker.auth })).json<{ url: string }>();
    const path = link.replace('/api', '');
    const claims = { sub: `victim-${stamp}`, email: mail('victim'), email_verified: true };
    expect((await google('c-csrf', claims, path)).headers.location).toBe('https://nysos.test/cuenta?google=expired');
    expect((await google('c-own', claims, path, { nysos_rt: attacker.rt })).headers.location).toBe('https://nysos.test/cuenta?google=linked');
  });

  describe('sesión', () => {
    it('en producción la cookie lleva __Host- (otro subdominio no puede fijarla) y se migra la antigua', async () => {
      const { rt } = await login(mail('ana'));
      const res = await secure.inject({ method: 'POST', url: '/auth/refresh', headers: from(), cookies: { nysos_rt: rt } });
      expect(res.statusCode).toBe(200);
      const next = res.cookies.find((c) => c.name === '__Host-nysos_rt')!;
      expect(next).toMatchObject({ secure: true, httpOnly: true, path: '/', sameSite: 'Strict' });
      expect(next.domain).toBeUndefined();
      expect(res.cookies.find((c) => c.name === 'nysos_rt')?.value).toBe('');
      // Con las dos presentes manda la protegida.
      const both = await secure.inject({ method: 'POST', url: '/auth/refresh', headers: from(), cookies: { nysos_rt: 'plantada', '__Host-nysos_rt': next.value } });
      expect(both.statusCode).toBe(200);
    });

    it('otro sitio no puede renovar ni cerrar la sesión', async () => {
      const { rt } = await login(mail('ana'));
      for (const site of ['cross-site', 'same-site'])
        for (const path of ['/auth/logout', '/auth/refresh'])
          expect((await app.inject({ method: 'POST', url: path, headers: { ...from(), 'sec-fetch-site': site }, cookies: { nysos_rt: rt } })).statusCode).toBe(403);
      expect((await app.inject({ method: 'POST', url: '/auth/refresh', headers: { ...from(), 'sec-fetch-site': 'same-origin' }, cookies: { nysos_rt: rt } })).statusCode).toBe(200);
    });
  });

  describe('fuerza bruta', () => {
    const attempt = (email: string, headers: Record<string, string>) => app.inject({ method: 'POST', url: '/auth/login', headers, payload: { email, password: 'incorrecta' } });

    it('falsear X-Forwarded-For no salta el límite por IP', async () => {
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await attempt(mail(`xff${i}`), { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.77` })).statusCode);
      expect(codes.at(-1)).toBe(429);
    });

    it('el límite por cuenta aguanta aunque cada intento venga de otra IP', async () => {
      await addUser(mail('brute'));
      for (let i = 0; i < 10; i++) expect((await attempt(mail('brute'), from())).statusCode).toBe(401);
      expect((await attempt(mail('brute').toUpperCase(), from())).statusCode).toBe(429);
      // El resto de cuentas no se ve afectado.
      await login(mail('ana'));
    });

    it('los inicios de sesión correctos no gastan intentos', async () => {
      await addUser(mail('asidua'));
      for (let i = 0; i < 12; i++) await login(mail('asidua'));
    });
  });

  describe('avisos push (SSRF)', () => {
    const subscription = (endpoint: string) => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } });

    it('solo acepta los servicios push de los navegadores', async () => {
      const { auth } = await login(mail('ana'));
      const put = async (endpoint: string) => (await app.inject({ method: 'PUT', url: '/reminders/push/subscription', headers: auth, payload: subscription(endpoint) })).statusCode;
      for (const bad of [
        'https://127.0.0.1:3000/health',
        'https://nysos-db-1:5432/',
        'https://169.254.169.254/latest/meta-data',
        'https://web.push.apple.com.evil.test/x',
        'https://evilpush.apple.com/x',
        'https://user@fcm.googleapis.com/x',
        'https://fcm.googleapis.com:8443/x',
      ])
        expect(await put(bad), bad).toBe(400);
      for (const good of ['https://web.push.apple.com/a', 'https://fcm.googleapis.com/fcm/send/a', 'https://updates.push.services.mozilla.com/wpush/v2/a', 'https://wns2-par02p.notify.windows.com/w/?token=a'])
        expect(await put(`${good}${stamp}`), good).toBe(200);
    });

    it('una suscripción antigua a otro host se borra sin llamarla', async () => {
      const u = await addUser(mail('push'));
      await db.insert(pushSubscriptions).values({ userId: u.id, endpoint: `https://10.0.0.5/${stamp}`, p256dh: 'p', auth: 'a' });
      const { auth } = await login(mail('push'));
      const res = await app.inject({ method: 'POST', url: '/reminders/push/test', headers: auth });
      expect(res.json()).toEqual({ sent: 0, results: [] });
      expect(pushed.some((e) => e.includes('10.0.0.5'))).toBe(false);
      expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, u.id))).toHaveLength(0);
    });
  });

  describe('inyección y errores', () => {
    it('el texto con SQL se guarda como texto y no altera la consulta', async () => {
      const { auth } = await login(mail('ana'));
      const name = `x'); drop table users; --`;
      const res = await app.inject({ method: 'POST', url: '/finance/accounts', headers: auth, payload: { name, kind: 'cash' } });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ name });
      const all = await app.inject({ method: 'POST', url: '/auth/login', headers: from(), payload: { email: `' or 1=1 --`, password } });
      expect(all.statusCode).toBe(401);
      expect((await app.inject({ method: 'GET', url: `/finance/transactions?month=${encodeURIComponent("2026-12' or '1'='1")}`, headers: auth })).statusCode).toBe(400);
      expect((await db.select().from(users).where(eq(users.email, mail('ana')))).length).toBe(1);
    });

    it('un dato que Postgres rechaza da 400 sin enseñar la consulta', async () => {
      const { auth } = await login(mail('ana'));
      const res = await app.inject({ method: 'POST', url: '/finance/accounts', headers: auth, payload: { name: 'a\u0000b', kind: 'cash' } });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toMatch(/insert|params|accounts/i);
    });

    it('un usuario no lee ni toca lo de otro', async () => {
      const a = await login(mail('ana'));
      await addUser(mail('bea'));
      const b = await login(mail('bea'));
      const goal = (await app.inject({ method: 'POST', url: '/goals/', headers: a.auth, payload: { kind: 'custom', title: 'A', unit: 'x', startValue: 0, targetValue: 1, startDate: '2026-12-01' } })).json<{ id: string }>();
      const account = (await app.inject({ method: 'POST', url: '/finance/accounts', headers: a.auth, payload: { name: 'A', kind: 'cash' } })).json<{ id: string }>();
      expect(goal.id && account.id).toBeTruthy();
      expect((await app.inject({ method: 'PATCH', url: `/goals/${goal.id}`, headers: b.auth, payload: { title: 'B' } })).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `/goals/${goal.id}/entries`, headers: b.auth, payload: { recordedOn: '2026-12-01', value: 1 } })).statusCode).toBe(404);
      const tx = { kind: 'expense', amountCents: 1, occurredOn: '2026-12-01', accountId: account.id };
      expect((await app.inject({ method: 'POST', url: '/finance/transactions', headers: b.auth, payload: tx })).statusCode).toBe(404);
      expect((await app.inject({ method: 'GET', url: '/finance/accounts', headers: b.auth })).json()).toEqual([]);
    });

    it('todas las rutas privadas exigen sesión', async () => {
      const paths = ['/account/', '/account/sessions', '/account/layout/', '/account/access-requests/', '/finance/accounts', '/finance/ingest-token', '/goals/', '/integrations/garmin', '/integrations/watch', '/integrations/apple-health/', '/reminders/push/status', '/reminders/supplements', '/auth/me', '/auth/google/identity', '/training/daily?from=2026-12-01&to=2026-12-02'];
      for (const path of paths) expect((await app.inject({ method: 'GET', url: path })).statusCode, path).toBe(401);
    });
  });
});
