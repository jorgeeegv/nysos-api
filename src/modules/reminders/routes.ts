import { z } from 'zod';
import { and, eq, notInArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { pushSubscriptions, supplementReminders, workerHeartbeats } from '../../db/schema/index.js';
import { pushToUser, SUPPLEMENT_REMINDERS_JOB, type Vapid } from './push.js';
import { isPushEndpoint } from './push-hosts.js';
import { isValidTimeZone, TIME_RE } from './schedule.js';

const Subscription = z.object({
  endpoint: z.url().max(2048).refine(isPushEndpoint, 'endpoint must be a browser push service'),
  keys: z.object({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(64) }),
});
const Reminder = z.object({
  supplementId: z.string().min(1).max(64),
  name: z.string().min(1).max(80),
  emoji: z.string().max(16).default('💊'),
  dose: z.string().max(80).default(''),
  /** "HH:MM", hora local del dispositivo. */
  time: z.string().regex(TIME_RE, 'time must be HH:MM'),
});
const ReminderOut = Reminder.extend({ timeZone: z.string(), lastSentOn: z.string().nullable(), takenOn: z.string().nullable() });
const Ok = z.object({ ok: z.literal(true) });
const ErrorBody = z.object({ error: z.string() });

type Opts = { db: Db; vapid: Vapid | null; appOrigin: string };

export const reminderRoutes: FastifyPluginAsyncZod<Opts> = async (app, { db, vapid, appOrigin }) => {
  app.addHook('onRequest', app.authenticate);

  const list = async (userId: string) =>
    (await db.select().from(supplementReminders).where(eq(supplementReminders.userId, userId))).map((r) => ({
      supplementId: r.supplementId,
      name: r.name,
      emoji: r.emoji,
      dose: r.dose,
      time: r.time,
      timeZone: r.timeZone,
      lastSentOn: r.lastSentOn,
      takenOn: r.takenOn,
    }));

  /** Clave pública VAPID para suscribirse; null si el servidor no tiene Web Push configurado. */
  app.get('/push/key', { schema: { tags: ['reminders'], response: { 200: z.object({ publicKey: z.string().nullable() }) } } }, async () => ({
    publicKey: vapid?.publicKey ?? null,
  }));

  /** Registra (o reasigna) la suscripción de este dispositivo. Idempotente: la PWA la reenvía en cada arranque. */
  app.put('/push/subscription', { schema: { tags: ['reminders'], body: Subscription, response: { 200: Ok } } }, async (req) => {
    const { endpoint, keys } = req.body;
    const userAgent = req.headers['user-agent']?.slice(0, 300) ?? null;
    await db
      .insert(pushSubscriptions)
      .values({ userId: req.user.sub, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent })
      .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: { userId: req.user.sub, p256dh: keys.p256dh, auth: keys.auth, userAgent } });
    return { ok: true as const };
  });

  app.delete('/push/subscription', { schema: { tags: ['reminders'], body: z.object({ endpoint: z.string() }), response: { 200: Ok } } }, async (req) => {
    await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, req.user.sub), eq(pushSubscriptions.endpoint, req.body.endpoint)));
    return { ok: true as const };
  });

  const Result = z.object({ host: z.string(), ok: z.boolean(), status: z.number().nullable(), reason: z.string().nullable() });

  /** Envía ya una notificación de prueba a todos los dispositivos del usuario y devuelve qué ha dicho cada servicio push. */
  app.post(
    '/push/test',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { tags: ['reminders'], response: { 200: z.object({ sent: z.number(), results: z.array(Result) }), 503: ErrorBody } } },
    async (req, reply) => {
      if (!vapid) return reply.code(503).send({ error: 'Web Push no está configurado en el servidor (faltan VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY).' });
      const { sent, results } = await pushToUser(
        db,
        vapid,
        req.user.sub,
        { web_push: 8030, notification: { title: 'Cultus', body: 'Las notificaciones funcionan ✅', navigate: new URL('/fitness', appOrigin).toString(), lang: 'es-ES', silent: false } },
        req.log,
      );
      return { sent, results };
    },
  );

  /**
   * Diagnóstico de avisos: si el servidor tiene claves, qué dispositivos hay (y si `endpoint` es uno de ellos),
   * qué contestó el servicio push la última vez y cuándo pasó el worker por última vez.
   */
  app.get(
    '/push/status',
    {
      schema: {
        tags: ['reminders'],
        querystring: z.object({ endpoint: z.string().optional() }),
        response: {
          200: z.object({
            configured: z.boolean(),
            publicKey: z.string().nullable(),
            thisDevice: z.boolean(),
            devices: z.array(
              z.object({
                host: z.string(),
                current: z.boolean(),
                userAgent: z.string().nullable(),
                createdAt: z.string(),
                lastAttemptAt: z.string().nullable(),
                lastSuccessAt: z.string().nullable(),
                lastStatus: z.number().nullable(),
                lastError: z.string().nullable(),
              }),
            ),
            reminders: z.number(),
            workerLastRunAt: z.string().nullable(),
          }),
        },
      },
    },
    async (req) => {
      const userId = req.user.sub;
      const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
      const [beat] = await db.select().from(workerHeartbeats).where(eq(workerHeartbeats.job, SUPPLEMENT_REMINDERS_JOB));
      const reminders = await db.select({ id: supplementReminders.id }).from(supplementReminders).where(eq(supplementReminders.userId, userId));
      const iso = (d: Date | null) => d?.toISOString() ?? null;
      const devices = subs.map((s) => ({
        host: new URL(s.endpoint).host,
        current: s.endpoint === req.query.endpoint,
        userAgent: s.userAgent,
        createdAt: s.createdAt.toISOString(),
        lastAttemptAt: iso(s.lastAttemptAt),
        lastSuccessAt: iso(s.lastSuccessAt),
        lastStatus: s.lastStatus,
        lastError: s.lastError,
      }));
      return {
        configured: Boolean(vapid),
        publicKey: vapid?.publicKey ?? null,
        thisDevice: devices.some((d) => d.current),
        devices,
        reminders: reminders.length,
        workerLastRunAt: iso(beat?.lastRunAt ?? null),
      };
    },
  );

  app.get('/supplements', { schema: { tags: ['reminders'], response: { 200: z.array(ReminderOut) } } }, async (req) => list(req.user.sub));

  /**
   * Sustituye la lista de recordatorios (los suplementos viven en el dispositivo; aquí solo su hora).
   * Conserva lastSentOn/takenOn de los que siguen para no repetir el aviso de hoy.
   */
  app.put(
    '/supplements',
    { schema: { tags: ['reminders'], body: z.object({ timeZone: z.string().refine(isValidTimeZone, 'invalid IANA time zone'), items: z.array(Reminder).max(50) }), response: { 200: z.array(ReminderOut) } } },
    async (req) => {
      const userId = req.user.sub;
      const { timeZone, items } = req.body;
      await db.transaction(async (tx) => {
        const keep = items.map((i) => i.supplementId);
        await tx
          .delete(supplementReminders)
          .where(keep.length ? and(eq(supplementReminders.userId, userId), notInArray(supplementReminders.supplementId, keep)) : eq(supplementReminders.userId, userId));
        for (const i of items) {
          const values = { name: i.name, emoji: i.emoji, dose: i.dose, time: i.time, timeZone, enabled: true, updatedAt: new Date() };
          await tx
            .insert(supplementReminders)
            .values({ userId, supplementId: i.supplementId, ...values })
            .onConflictDoUpdate({ target: [supplementReminders.userId, supplementReminders.supplementId], set: values });
        }
      });
      return list(userId);
    },
  );

  /** Marca (o desmarca) la toma de un día: si es hoy y ya está tomado, no se envía el recordatorio. */
  app.put(
    '/supplements/:supplementId/intake',
    { schema: { tags: ['reminders'], params: z.object({ supplementId: z.string() }), body: z.object({ day: z.iso.date(), taken: z.boolean() }), response: { 200: Ok } } },
    async (req) => {
      const { day, taken } = req.body;
      const where = and(eq(supplementReminders.userId, req.user.sub), eq(supplementReminders.supplementId, req.params.supplementId));
      if (taken) await db.update(supplementReminders).set({ takenOn: day }).where(where);
      else await db.update(supplementReminders).set({ takenOn: null }).where(and(where, eq(supplementReminders.takenOn, day)));
      return { ok: true as const };
    },
  );
};
