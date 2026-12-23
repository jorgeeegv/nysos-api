import { z } from 'zod';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../../db/client.js';
import { appleHealthDaily, appleHealthTokens } from '../../../db/schema/index.js';
import { isActiveUser } from '../../auth/service.js';
import { bearerToken, hashToken, newToken } from '../../../lib/tokens.js';
import { HealthPayloadError, parseHealthPayload, type DayMetrics } from './parse.js';

const TOKEN_PREFIX = 'nyh_';
/** Margen de fechas aceptadas: el Atajo manda los últimos días y el iPhone puede ir hasta un día por delante de UTC. */
const MAX_PAST_DAYS = 400;
const DAY_MS = 86_400_000;

const Status = z.object({ configured: z.boolean(), createdAt: z.string().nullable(), lastUsedAt: z.string().nullable() });
const Daily = z.object({ day: z.string(), steps: z.number().nullable(), sleepSeconds: z.number().nullable(), weightKg: z.number().nullable(), restingHr: z.number().nullable() });
const Range = z.object({ from: z.iso.date(), to: z.iso.date() }).refine((r) => r.from <= r.to, { message: 'from must be <= to' });
const ErrorBody = z.object({ error: z.string() });

/** Conexión con Apple Salud desde la PWA (sesión del usuario). */
export const appleHealthRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  const status = async (userId: string) => {
    const [t] = await db.select().from(appleHealthTokens).where(eq(appleHealthTokens.userId, userId));
    return { configured: !!t, createdAt: t?.createdAt.toISOString() ?? null, lastUsedAt: t?.lastUsedAt?.toISOString() ?? null };
  };

  app.get('/', { schema: { tags: ['integrations'], response: { 200: Status } } }, async (req) => status(req.user.sub));

  /** Crea o rota el token (el anterior deja de valer). El valor solo se devuelve aquí, una vez. */
  app.post(
    '/token',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } }, schema: { tags: ['integrations'], response: { 200: Status.extend({ token: z.string() }) } } },
    async (req) => {
      const userId = req.user.sub;
      const token = newToken(TOKEN_PREFIX);
      const values = { tokenHash: hashToken(token), createdAt: new Date(), lastUsedAt: null };
      await db.insert(appleHealthTokens).values({ userId, ...values }).onConflictDoUpdate({ target: appleHealthTokens.userId, set: values });
      return { token, ...(await status(userId)) };
    },
  );

  /** Desconecta y borra los datos recibidos: siguen en la app Salud del iPhone. */
  app.delete('/', { schema: { tags: ['integrations'], response: { 204: z.null() } } }, async (req, reply) => {
    await db.transaction(async (tx) => {
      await tx.delete(appleHealthTokens).where(eq(appleHealthTokens.userId, req.user.sub));
      await tx.delete(appleHealthDaily).where(eq(appleHealthDaily.userId, req.user.sub));
    });
    return reply.code(204).send(null);
  });

  app.get('/daily', { schema: { tags: ['integrations'], querystring: Range, response: { 200: z.array(Daily) } } }, async (req) => {
    const t = appleHealthDaily;
    return db
      .select({ day: t.day, steps: t.steps, sleepSeconds: t.sleepSeconds, weightKg: t.weightKg, restingHr: t.restingHr })
      .from(t)
      .where(and(eq(t.userId, req.user.sub), gte(t.day, req.query.from), lte(t.day, req.query.to)))
      .orderBy(asc(t.day));
  });
};

const List = z.union([z.string().max(200_000), z.number()]).optional();
/** Cada campo es una lista en texto, un valor por línea, tal y como Atajos convierte una variable con varias muestras. */
const IngestIn = z.object({
  steps: List,
  stepsDates: List,
  sleepStages: List,
  sleepStarts: List,
  sleepEnds: List,
  weight: List,
  weightDates: List,
  restingHr: List,
  restingHrDates: List,
});
const IngestOut = z.object({
  /** Resumen legible para «Mostrar resultado» en el Atajo. */
  message: z.string(),
  days: z.object({ steps: z.number(), sleep: z.number(), weight: z.number(), restingHr: z.number() }),
});

/** Webhook del Atajo de iOS. Autenticado con el token del usuario, no con la sesión de la PWA. */
export const appleHealthIngestRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.post(
    '/ingest',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags: ['integrations'], body: IngestIn, response: { 200: IngestOut, 401: ErrorBody, 422: ErrorBody } },
    },
    async (req, reply) => {
      const token = bearerToken(req.headers.authorization, TOKEN_PREFIX);
      if (!token) return reply.code(401).send({ error: 'Falta el token de Salud (Authorization: Bearer nyh_…).' });
      const [cred] = await db.select({ userId: appleHealthTokens.userId }).from(appleHealthTokens).where(eq(appleHealthTokens.tokenHash, hashToken(token)));
      if (!cred || !(await isActiveUser(db, cred.userId))) return reply.code(401).send({ error: 'Token de Salud no válido. Genera otro en Cuenta › Salud del iPhone.' });
      const { userId } = cred;

      let parsed: DayMetrics[];
      try {
        parsed = parseHealthPayload(req.body);
      } catch (err) {
        if (err instanceof HealthPayloadError) return reply.code(422).send({ error: err.message });
        throw err;
      }
      const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
      const min = iso(Date.now() - MAX_PAST_DAYS * DAY_MS);
      const max = iso(Date.now() + DAY_MS);
      const rows = parsed.filter((d) => d.day >= min && d.day <= max);
      if (!rows.length) return reply.code(422).send({ error: 'No ha llegado ningún dato. Revisa que Atajos tenga permiso en Salud y que el iPhone esté desbloqueado.' });

      const t = appleHealthDaily;
      const incoming = { steps: sql`excluded.steps`, sleepSeconds: sql`excluded.sleep_seconds`, weightKg: sql`excluded.weight_kg`, restingHr: sql`excluded.resting_hr` };
      type Metric = keyof typeof incoming;
      const latest = (key: Metric) => sql`coalesce(${incoming[key]}, ${t[key]})`;
      /**
       * «Últimos N días» en Atajos cuenta desde la hora actual, así que el día más antiguo del envío llega a medias:
       * en ese no se baja lo que ya había. En el resto manda lo último recibido.
       */
      const keepOldest = (key: Metric) => {
        const oldest = rows.find((r) => r[key] !== undefined)?.day;
        return oldest ? sql`case when ${t.day} = ${oldest}::date then greatest(${incoming[key]}, ${t[key]}) else ${latest(key)} end` : sql`${t[key]}`;
      };
      await db.transaction(async (tx) => {
        await tx
          .insert(t)
          .values(rows.map((r) => ({ userId, ...r })))
          .onConflictDoUpdate({
            target: [t.userId, t.day],
            set: { steps: keepOldest('steps'), sleepSeconds: keepOldest('sleepSeconds'), weightKg: latest('weightKg'), restingHr: latest('restingHr'), updatedAt: new Date() },
          });
        await tx.update(appleHealthTokens).set({ lastUsedAt: new Date() }).where(eq(appleHealthTokens.userId, userId));
      });

      const count = (key: keyof DayMetrics) => rows.filter((r) => r[key] !== undefined).length;
      const days = { steps: count('steps'), sleep: count('sleepSeconds'), weight: count('weightKg'), restingHr: count('restingHr') };
      return { message: `Cultus ha guardado: pasos ${days.steps} días, sueño ${days.sleep}, peso ${days.weight}, pulso ${days.restingHr}.`, days };
    },
  );
};
