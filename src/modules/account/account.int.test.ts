import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { refreshTokens, users } from '../../db/schema/index.js';
import { buildServer } from '../../server.js';
import { hashPassword, REFRESH_TTL_DAYS, REUSE_GRACE_MS, rotateRefreshToken, issueRefreshToken } from '../auth/service.js';
import type { Env } from '../../config.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;

describe.skipIf(!url)('ajustes de cuenta y sesión persistente', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  const email = `ajustes-${Date.now()}@test.local`;
  const password = 'contraseña-larga-1';
  const UA_PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
  const UA_DESK = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/150.0 Safari/537.36';

  let ip = 0;
  const login = async (ua: string) => {
    // IP distinta por login para no chocar con el rate limit de /auth/login (5/min).
    const headers = { 'user-agent': ua, 'x-forwarded-for': `10.0.0.${++ip}` };
    const res = await app.inject({ method: 'POST', url: '/auth/login', headers, payload: { email, password } });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === 'nysos_rt')!;
    return { access: res.json<{ accessToken: string }>().accessToken, rt: cookie.value, cookie };
  };
  const auth = (s: { access: string; rt: string }) => ({ authorization: `Bearer ${s.access}`, cookie: `nysos_rt=${s.rt}` });

  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: url!,
      ENCRYPTION_KEY: '0'.repeat(64),
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'http://localhost:5173',
      RP_ID: 'localhost',
      RP_NAME: "NySo's",
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: false,
      GARMIN_MIN_SYNC_HOURS: 3,
    } satisfies Env;
    app = await buildServer(env, db);
    await db.insert(users).values({ email, passwordHash: await hashPassword(password) });
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.email, email));
    await app?.close();
    await pool.end();
  });

  it('el refresh token es de larga duración y se renueva en cada uso (deslizante)', async () => {
    const s = await login(UA_PHONE);
    const days = (s.cookie.expires!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(REFRESH_TTL_DAYS - 1);

    const res = await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `nysos_rt=${s.rt}` } });
    expect(res.statusCode).toBe(200);
    const next = res.cookies.find((c) => c.name === 'nysos_rt')!;
    expect(next.value).not.toBe(s.rt);
    expect(next.expires!.getTime()).toBeGreaterThanOrEqual(s.cookie.expires!.getTime());
  });

  it('reutilizar un token dentro del margen no cierra la sesión; fuera del margen revoca la familia', async () => {
    const [u] = await db.select().from(users).where(eq(users.email, email));
    const first = await issueRefreshToken(db, u!.id);
    const t0 = new Date();
    await rotateRefreshToken(db, first.token, null, t0);
    // Segunda pestaña con el mismo token, 5 s después: sigue dentro.
    const again = await rotateRefreshToken(db, first.token, null, new Date(t0.getTime() + 5_000));
    expect(again.userId).toBe(u!.id);
    // Mucho después: es reutilización (robo) y se revoca toda la familia.
    await expect(rotateRefreshToken(db, first.token, null, new Date(t0.getTime() + REUSE_GRACE_MS + 60_000))).rejects.toThrow('refresh_reused');
    await expect(rotateRefreshToken(db, again.token)).rejects.toThrow('invalid_refresh');
  });

  it('lee y actualiza el perfil y el tema', async () => {
    const s = await login(UA_PHONE);
    const get = await app.inject({ method: 'GET', url: '/account', headers: auth(s) });
    expect(get.json()).toMatchObject({ email, displayName: null, theme: 'system' });

    const patch = await app.inject({ method: 'PATCH', url: '/account', headers: auth(s), payload: { displayName: '  Jorge  ', theme: 'dark' } });
    expect(patch.statusCode).toBe(200);
    expect(patch.json()).toMatchObject({ displayName: 'Jorge', theme: 'dark' });
  });

  it('cambiar el email exige la contraseña actual', async () => {
    const s = await login(UA_PHONE);
    const bad = await app.inject({ method: 'PATCH', url: '/account', headers: auth(s), payload: { email: 'otro@test.local' } });
    expect(bad.statusCode).toBe(400);
    const wrong = await app.inject({ method: 'PATCH', url: '/account', headers: auth(s), payload: { email: 'otro@test.local', currentPassword: 'no-es-esta' } });
    expect(wrong.statusCode).toBe(403);
    const same = await app.inject({ method: 'PATCH', url: '/account', headers: auth(s), payload: { email: email.toUpperCase(), currentPassword: 'irrelevante' } });
    expect(same.statusCode).toBe(200);
  });

  it('lista sesiones, cierra otra y el cambio de contraseña cierra las demás', async () => {
    await db.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.userId, (await db.select().from(users).where(eq(users.email, email)))[0]!.id));
    const phone = await login(UA_PHONE);
    const desk = await login(UA_DESK);
    const tablet = await login(UA_DESK);

    const list = await app.inject({ method: 'GET', url: '/account/sessions', headers: auth(phone) });
    const sessions = list.json<{ id: string; current: boolean; userAgent: string }[]>();
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((x) => x.current)).toHaveLength(1);
    expect(sessions.find((x) => x.current)!.userAgent).toBe(UA_PHONE);

    const other = sessions.find((x) => !x.current)!;
    expect((await app.inject({ method: 'DELETE', url: `/account/sessions/${other.id}`, headers: auth(phone) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/account/sessions', headers: auth(phone) })).json()).toHaveLength(2);

    const change = await app.inject({
      method: 'PUT',
      url: '/account/password',
      headers: auth(phone),
      payload: { currentPassword: password, newPassword: password },
    });
    expect(change.statusCode).toBe(204);
    for (const s of [desk, tablet]) {
      expect((await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `nysos_rt=${s.rt}` } })).statusCode).toBe(401);
    }
    expect((await app.inject({ method: 'POST', url: '/auth/refresh', headers: { cookie: `nysos_rt=${phone.rt}` } })).statusCode).toBe(200);
  });

  it('las secciones empiezan sin elegir, se guardan normalizadas y exigen una activa', async () => {
    const s = await login(UA_PHONE);
    const get = async () => (await app.inject({ method: 'GET', url: '/account/layout', headers: auth(s) })).json();
    const put = (sections: object[]) => app.inject({ method: 'PUT', url: '/account/layout', headers: auth(s), payload: { version: 1, home: 'fitness', sections } });
    expect(await get()).toBeNull();
    expect((await put([{ id: 'finanzas', enabled: false, blocks: [] }])).statusCode).toBe(422);
    expect((await put([{ id: 'finanzas', enabled: true, blocks: ['simulador'] }])).statusCode).toBe(200);
    expect(await get()).toMatchObject({ home: 'finanzas', sections: [{ id: 'finanzas', enabled: true, blocks: ['simulador'] }, { id: 'inicio', enabled: false }, { id: 'objetivos', enabled: false }, { id: 'fitness', enabled: false }] });
  });

  it('borrar la cuenta pide confirmación y elimina también sus movimientos', async () => {
    const add = async (passwordHash: string | null) => {
      const mail = `borrar-${passwordHash ? 'pw' : 'google'}-${Date.now()}@test.local`;
      const [u] = await db.insert(users).values({ email: mail, passwordHash }).returning();
      return { id: u!.id, mail, headers: { authorization: `Bearer ${app.jwt.sign({ sub: u!.id })}` } };
    };
    const del = async (headers: Record<string, string>, payload: object) => (await app.inject({ method: 'DELETE', url: '/account', headers, payload })).statusCode;
    const exists = async (id: string) => (await db.select().from(users).where(eq(users.id, id))).length === 1;

    const withPassword = await add(await hashPassword(password));
    const { headers } = withPassword;
    const accountId = (await app.inject({ method: 'POST', url: '/finance/accounts', headers, payload: { name: 'Principal', kind: 'checking' } })).json<{ id: string }>().id;
    const tx = await app.inject({ method: 'POST', url: '/finance/transactions', headers, payload: { kind: 'expense', amountCents: 100, currency: 'EUR', occurredOn: '2026-12-01', accountId } });
    expect(tx.statusCode).toBe(201);
    expect(await del(headers, {})).toBe(403);
    expect(await exists(withPassword.id)).toBe(true);
    expect(await del(headers, { currentPassword: password })).toBe(204);
    expect(await exists(withPassword.id)).toBe(false);

    const google = await add(null);
    expect(await del(google.headers, { confirmEmail: 'otro@test.local' })).toBe(403);
    expect(await del(google.headers, { confirmEmail: google.mail })).toBe(204);
  });
});
