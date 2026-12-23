import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { createDb } from '../../db/client.js';
import { pushSubscriptions, supplementReminders, users } from '../../db/schema/index.js';
import { buildServer } from '../../server.js';
import type { Env } from '../../config.js';

const sent: { endpoint: string; body: string }[] = [];
vi.mock('web-push', async (orig) => {
  const real = await orig<typeof import('web-push')>();
  return {
    ...real,
    sendNotification: vi.fn(async (sub: { endpoint: string }, body: string) => {
      if (sub.endpoint.includes('gone')) throw new real.WebPushError('gone', 410, {}, '', sub.endpoint);
      if (sub.endpoint.includes('badjwt')) throw new real.WebPushError('Received unexpected response code', 403, {}, '{"reason":"BadJwtToken"}', sub.endpoint);
      sent.push({ endpoint: sub.endpoint, body });
      return { statusCode: 201, body: '', headers: {} };
    }),
  };
});
const { dispatchSupplementReminders } = await import('./push.js');

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;
const vapid = { subject: 'https://nysos.example', publicKey: 'B'.repeat(87), privateKey: 'k'.repeat(43) };
const log = { info: () => {}, warn: () => {} };

describe.skipIf(!url)('recordatorios de suplementos (API + envío)', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  let app: FastifyInstance;
  const email = `remind-${Date.now()}@test.local`;
  let userId = '';
  let token = '';

  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: url!,
      ENCRYPTION_KEY: '0'.repeat(64),
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'https://nysos.example',
      RP_ID: 'localhost',
      RP_NAME: 'Cultus',
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: false,
      GARMIN_MIN_SYNC_HOURS: 3,
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
    } satisfies Env;
    app = await buildServer(env, db);
    const [u] = await db.insert(users).values({ email, passwordHash: 'x' }).returning();
    userId = u!.id;
    token = app.jwt.sign({ sub: userId });
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.email, email));
    await app?.close();
    await pool.end();
  });

  const h = () => ({ authorization: `Bearer ${token}` });

  it('expone la clave pública y guarda la suscripción de forma idempotente', async () => {
    expect((await app.inject({ method: 'GET', url: '/reminders/push/key', headers: h() })).json()).toEqual({ publicKey: vapid.publicKey });
    const sub = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'p', auth: 'a' } };
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: 'PUT', url: '/reminders/push/subscription', headers: h(), payload: sub })).statusCode).toBe(200);
    await app.inject({ method: 'PUT', url: '/reminders/push/subscription', headers: h(), payload: { ...sub, endpoint: 'https://web.push.apple.com/gone' } });
    expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))).toHaveLength(2);
    expect((await app.inject({ method: 'PUT', url: '/reminders/push/subscription', headers: h(), payload: { ...sub, endpoint: 'http://insecure' } })).statusCode).toBe(400);
  });

  it('sustituye la lista de recordatorios y valida hora y zona', async () => {
    const put = (payload: object) => app.inject({ method: 'PUT', url: '/reminders/supplements', headers: h(), payload });
    expect((await put({ timeZone: 'Europe/Madrid', items: [{ supplementId: 'omega3', name: 'Omega 3', time: '25:00' }] })).statusCode).toBe(400);
    expect((await put({ timeZone: 'Marte/Olympus', items: [] })).statusCode).toBe(400);
    await put({ timeZone: 'Europe/Madrid', items: [{ supplementId: 'x', name: 'X', time: '10:00' }] });
    const res = await put({
      timeZone: 'Europe/Madrid',
      items: [
        { supplementId: 'omega3', name: 'Omega 3', emoji: '🐟', time: '09:00' },
        { supplementId: 'mg', name: 'Magnesio', emoji: '🌙', dose: '300 mg', time: '09:00' },
        { supplementId: 'multi', name: 'Multi', time: '22:00' },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().map((r: { supplementId: string }) => r.supplementId).sort()).toEqual(['mg', 'multi', 'omega3']);
  });

  it('envía un aviso agrupado a su hora, una vez al día, salta lo ya tomado y borra suscripciones caducadas', async () => {
    const nineOFive = new Date('2026-12-11T08:05:00Z'); // 09:05 en Madrid
    await app.inject({ method: 'PUT', url: '/reminders/supplements/mg/intake', headers: h(), payload: { day: '2026-12-11', taken: true } });

    sent.length = 0;
    await dispatchSupplementReminders(db, vapid, 'https://nysos.example', log, nineOFive);
    expect(sent).toHaveLength(1);
    const msg = JSON.parse(sent[0]!.body);
    expect(msg.web_push).toBe(8030);
    expect(msg.notification.title).toBe('Toca Omega 3');
    expect(msg.notification.navigate).toBe('https://nysos.example/entreno/recordatorio?dia=2026-12-11&ids=omega3');
    // La suscripción que devolvió 410 se ha borrado.
    expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId))).toHaveLength(1);

    sent.length = 0;
    await dispatchSupplementReminders(db, vapid, 'https://nysos.example', log, new Date('2026-12-11T08:06:00Z'));
    expect(sent).toHaveLength(0);

    // Desmarcar no reenvía hoy (ya se envió), y el día siguiente vuelve a tocar.
    await app.inject({ method: 'PUT', url: '/reminders/supplements/mg/intake', headers: h(), payload: { day: '2026-12-11', taken: false } });
    const [mg] = await db.select().from(supplementReminders).where(eq(supplementReminders.supplementId, 'mg'));
    expect(mg?.takenOn).toBeNull();
    await dispatchSupplementReminders(db, vapid, 'https://nysos.example', log, new Date('2026-12-12T08:01:00Z'));
    expect(JSON.parse(sent[0]!.body).notification.title).toBe('Toca tomar tus suplementos');
  });

  it('diagnóstico: guarda el motivo del fallo, lo devuelve en la prueba y en /push/status, con la última pasada del worker', async () => {
    await app.inject({ method: 'PUT', url: '/reminders/push/subscription', headers: h(), payload: { endpoint: 'https://web.push.apple.com/badjwt', keys: { p256dh: 'p', auth: 'a' } } });
    const test = await app.inject({ method: 'POST', url: '/reminders/push/test', headers: h() });
    expect(test.statusCode).toBe(200);
    const body = test.json();
    expect(body.sent).toBe(1);
    expect(body.results).toContainEqual({ host: 'web.push.apple.com', ok: false, status: 403, reason: 'BadJwtToken' });

    const st = await app.inject({ method: 'GET', url: `/reminders/push/status?endpoint=${encodeURIComponent('https://web.push.apple.com/badjwt')}`, headers: h() });
    const status = st.json();
    expect(status.configured).toBe(true);
    expect(status.thisDevice).toBe(true);
    expect(status.reminders).toBe(3);
    const bad = status.devices.find((d: { current: boolean }) => d.current);
    expect(bad).toMatchObject({ lastStatus: 403, lastError: 'BadJwtToken' });
    expect(status.devices.find((d: { current: boolean }) => !d.current)).toMatchObject({ lastStatus: 201, lastError: null });
    expect(status.workerLastRunAt).toBe('2026-12-12T08:01:00.000Z');
  });
});
