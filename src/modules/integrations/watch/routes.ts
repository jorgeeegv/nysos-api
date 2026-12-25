import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../../db/client.js';
import { activities, dailyHealth, watchSettings } from '../../../db/schema/index.js';
import { isoDateInTz } from '../../../lib/dates.js';
import { isActiveUser } from '../../auth/service.js';
import { sportOf } from '../activities/index.js';
import { parseWatchSamples, parseWatchWorkouts, type NightSleep } from './parse.js';

const TOKEN_PREFIX = 'nyh_';
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const Brand = z.enum(['garmin', 'xiaomi']);
const Watch = z.object({
  brand: Brand,
  /** Xiaomi: hay token para el Atajo. El valor no se puede volver a consultar. */
  tokenCreatedAt: z.string().nullable(),
  lastReceivedAt: z.string().nullable(),
});
const ErrorBody = z.object({ error: z.string() });

const find = async (db: Db, userId: string) => (await db.select().from(watchSettings).where(eq(watchSettings.userId, userId)))[0];

export const watchBrand = async (db: Db, userId: string) => (await find(db, userId))?.brand ?? 'garmin';

export const watchRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  const info = (row: typeof watchSettings.$inferSelect | undefined) => ({
    brand: row?.brand ?? ('garmin' as const),
    tokenCreatedAt: row?.tokenCreatedAt?.toISOString() ?? null,
    lastReceivedAt: row?.lastReceivedAt?.toISOString() ?? null,
  });

  app.get('', { schema: { tags: ['integrations'], response: { 200: Watch } } }, async (req) => info(await find(db, req.user.sub)));

  /** Cambia de reloj sin borrar nada: la clave de Garmin y el token de Xiaomi se conservan. */
  app.put('', { schema: { tags: ['integrations'], body: z.object({ brand: Brand }), response: { 200: Watch } } }, async (req) => {
    const { brand } = req.body;
    const [row] = await db.insert(watchSettings).values({ userId: req.user.sub, brand }).onConflictDoUpdate({ target: watchSettings.userId, set: { brand } }).returning();
    return info(row);
  });

  /** Crea o rota el token del Atajo (el anterior deja de valer). Solo se devuelve aquí, una vez. */
  app.post(
    '/token',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { tags: ['integrations'], response: { 200: Watch.extend({ token: z.string() }) } } },
    async (req) => {
      const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
      const set = { brand: 'xiaomi' as const, tokenHash: hashToken(token), tokenCreatedAt: new Date() };
      const [row] = await db.insert(watchSettings).values({ userId: req.user.sub, ...set }).onConflictDoUpdate({ target: watchSettings.userId, set }).returning();
      return { token, ...info(row) };
    },
  );
};

const Samples = z.string().max(500_000).optional();

/** Recibe del Atajo los pasos, el sueño y los entrenos que Mi Fitness escribe en Salud de Apple. */
export const watchIngestRoutes: FastifyPluginAsyncZod<{ db: Db; timeZone: string }> = async (app, { db, timeZone }) => {
  app.post(
    '/ingest',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        tags: ['integrations'],
        body: z.object({ steps: Samples, sleep: Samples, workouts: Samples }),
        response: { 200: z.object({ days: z.number(), workouts: z.number(), skipped: z.number() }), 401: ErrorBody, 409: ErrorBody, 422: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!token.startsWith(TOKEN_PREFIX)) return reply.code(401).send({ error: 'Falta el token del reloj (Authorization: Bearer nyh_…).' });
      const [owner] = await db.select().from(watchSettings).where(eq(watchSettings.tokenHash, hashToken(token)));
      if (!owner || !(await isActiveUser(db, owner.userId))) return reply.code(401).send({ error: 'Token del reloj no válido: crea otro en Cultus y pégalo en el Atajo.' });
      if (owner.brand !== 'xiaomi') return reply.code(409).send({ error: 'En Cultus tienes elegido Garmin. Cambia a Xiaomi en Cuenta › Reloj.' });

      const { days, skipped: badSamples } = parseWatchSamples(req.body);
      const { workouts, skipped: badWorkouts } = parseWatchWorkouts(req.body.workouts);
      const skipped = badSamples + badWorkouts;
      if (days.size === 0 && workouts.length === 0)
        return reply.code(422).send({ error: skipped ? 'No se han podido leer las fechas: ponlas en formato ISO 8601 con hora.' : 'No han llegado muestras: revisa que Mi Fitness escriba en Salud.' });

      const { userId } = owner;
      const today = isoDateInTz(new Date(), timeZone);
      await db.transaction(async (tx) => {
        // Bloquea el reloj del usuario: dos envíos a la vez no se pisan.
        await tx.select({ id: watchSettings.userId }).from(watchSettings).where(eq(watchSettings.userId, userId)).for('update');
        const rows = await tx.select().from(dailyHealth).where(and(eq(dailyHealth.userId, userId), inArray(dailyHealth.day, [...days.keys()])));
        const existing = new Map(rows.map((r) => [r.day, r]));

        for (const [day, sent] of days) {
          const prev = existing.get(day);
          const prevRaw = (prev?.raw ?? {}) as { source?: string; sleep?: NightSleep | null };
          const mine = prevRaw.source === 'xiaomi';
          // Los días pasados que registró Garmin no se tocan; el de hoy pasa a ser del Xiaomi.
          if (prev && !mine && day !== today && (prev.steps !== null || prev.sleepSeconds !== null)) continue;

          // El primer día de la ventana del Atajo llega a medias: nunca se baja un dato ya guardado.
          const prevSteps = mine ? (prev?.steps ?? null) : null;
          const prevSleep = mine ? (prevRaw.sleep ?? null) : null;
          const steps = sent.steps === null ? prevSteps : Math.max(sent.steps, prevSteps ?? 0);
          const sleep = sent.sleep && sent.sleep.sleepTimeSeconds >= (prevSleep?.sleepTimeSeconds ?? 0) ? sent.sleep : prevSleep;
          const values = {
            steps,
            sleepSeconds: sleep?.sleepTimeSeconds ?? null,
            restingHr: null,
            sleepScore: null,
            hrvLastNightAvg: null,
            caloriesTotal: null,
            intensityMinutes: null,
            stressAvg: null,
            bodyBatteryHigh: null,
            bodyBatteryLow: null,
            respirationAvg: null,
            spo2Avg: null,
            // Mismos nombres que el DailySleepDTO de Garmin: /training/daily y /training/sleep lo leen sin cambios.
            raw: { source: 'xiaomi', sleep },
            updatedAt: new Date(),
          };
          await tx.insert(dailyHealth).values({ userId, day, ...values }).onConflictDoUpdate({ target: [dailyHealth.userId, dailyHealth.day], set: values });
        }
        for (const w of workouts) {
          // Salud no da un id por el Atajo: el inicio y el deporte identifican el entreno, y reenviarlo lo actualiza.
          const externalId = `${Math.floor(w.startedAt.getTime() / 60_000)}:${sportOf('xiaomi', w.type)}`;
          const values = { ...w, raw: { source: 'xiaomi' } };
          await tx
            .insert(activities)
            .values({ userId, source: 'xiaomi', externalId, ...values })
            .onConflictDoUpdate({
              target: [activities.userId, activities.source, activities.externalId],
              // Si esta vez llega sin distancia o calorías, se conservan las que había.
              set: { ...values, distanceM: w.distanceM ?? sql`${activities.distanceM}`, calories: w.calories ?? sql`${activities.calories}` },
            });
        }
        await tx.update(watchSettings).set({ lastReceivedAt: new Date() }).where(eq(watchSettings.userId, userId));
      });
      return { days: days.size, workouts: workouts.length, skipped };
    },
  );
};
