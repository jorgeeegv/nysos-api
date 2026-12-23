import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { integrations } from '../../db/schema/index.js';
import { encryptSecret } from '../../lib/crypto.js';
import { GarminError, GarminPersonalClient } from './garmin/client.js';
import { watchBrand } from './watch/routes.js';
import { syncIntegration, type SyncDeps } from './garmin/sync.js';

/** La clave nunca sale de la API: la PWA solo sabe si hay una guardada y puede sustituirla. */
const Status = z.object({
  connected: z.boolean(),
  keyExpiresAt: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  /** A sync is running right now (the PWA polls while true). */
  syncing: z.boolean(),
  /** Earliest moment the PWA may trigger the next sync (min interval or Garmin cooldown). */
  nextSyncAt: z.string().nullable(),
});
const SyncTrigger = z.object({ started: z.boolean(), reason: z.enum(['started', 'fresh', 'running', 'rate_limited']), nextSyncAt: z.string().nullable() });
const ErrorBody = z.object({ error: z.string() });
/** garmin_key_rejected: Garmin no acepta la clave. garmin_unavailable: Garmin no responde; la clave puede ser válida. */
const KeyError = z.object({ error: z.enum(['garmin_key_rejected', 'garmin_unavailable']) });
/** Sincronización manual (botón de la PWA): se salta la espera mínima pero no baja de este suelo entre dos syncs. */
export const MANUAL_SYNC_FLOOR_MS = 2 * 60_000;

type Opts = {
  db: Db;
  sync: Omit<SyncDeps, 'db' | 'log'>;
  /** Minimum time between syncs; they only happen on demand from the PWA (Fitness open and visible). */
  minSyncIntervalMs: number;
};

export const integrationRoutes: FastifyPluginAsyncZod<Opts> = async (app, { db, sync, minSyncIntervalMs }) => {
  app.addHook('onRequest', app.authenticate);

  const find = async (userId: string) =>
    (await db.select().from(integrations).where(and(eq(integrations.userId, userId), eq(integrations.provider, 'garmin'))))[0];

  /** Next allowed sync: after the min interval since the last success and after any Garmin cooldown. */
  const nextSyncAt = (row: typeof integrations.$inferSelect | undefined) => {
    if (!row) return null;
    const after = Math.max(row.lastSyncAt ? row.lastSyncAt.getTime() + minSyncIntervalMs : 0, row.rateLimitedUntil?.getTime() ?? 0);
    return after > 0 ? new Date(after) : null;
  };
  const isSyncing = (row: typeof integrations.$inferSelect | undefined) => Boolean(row?.syncLockedUntil && row.syncLockedUntil > new Date());

  const status = (row: typeof integrations.$inferSelect | undefined) => ({
    connected: Boolean(row),
    keyExpiresAt: row?.keyExpiresAt?.toISOString() ?? null,
    lastSyncAt: row?.lastSyncAt?.toISOString() ?? null,
    lastError: row?.lastError ?? null,
    syncing: isSyncing(row),
    nextSyncAt: nextSyncAt(row)?.toISOString() ?? null,
  });

  app.get('/garmin', { schema: { tags: ['integrations'], response: { 200: Status } } }, async (req) => status(await find(req.user.sub)));

  app.put(
    '/garmin',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['integrations'],
        body: z.object({ apiKey: z.string().trim().min(10).max(4096), keyExpiresOn: z.iso.date().nullable().default(null) }),
        response: { 202: Status, 400: KeyError, 502: KeyError },
      },
    },
    async (req, reply) => {
      // Validate the key against Garmin before storing it.
      try {
        await (sync.clientFactory ?? ((k) => new GarminPersonalClient(k)))(req.body.apiKey).getAccessToken();
      } catch (err) {
        if (err instanceof GarminError && (err.status === 401 || err.status === 403)) return reply.code(400).send({ error: 'garmin_key_rejected' as const });
        req.log.warn({ status: err instanceof GarminError ? err.status : undefined }, 'garmin key validation failed');
        return reply.code(502).send({ error: 'garmin_unavailable' as const });
      }
      const values = {
        secretEnc: encryptSecret(req.body.apiKey, sync.encryptionKey),
        keyExpiresAt: req.body.keyExpiresOn ? new Date(`${req.body.keyExpiresOn}T00:00:00Z`) : null,
        lastError: null,
      };
      const [row] = await db
        .insert(integrations)
        .values({ userId: req.user.sub, provider: 'garmin', ...values })
        .onConflictDoUpdate({ target: [integrations.userId, integrations.provider], set: values })
        .returning();

      // Initial backfill runs in the background; the PWA polls GET /garmin for lastSyncAt.
      void syncIntegration({ ...sync, db, log: req.log }, row!).catch((err) => req.log.error({ err }, 'initial garmin sync failed'));
      return reply.code(202).send({ ...status(row), syncing: true });
    },
  );

  app.post(
    '/garmin/sync',
    {
      config: { rateLimit: { max: 6, timeWindow: '1 minute' } },
      schema: {
        tags: ['integrations'],
        body: z.object({ force: z.boolean().optional() }).nullish(),
        response: { 200: SyncTrigger, 202: SyncTrigger, 404: ErrorBody },
      },
    },
    // Called by the PWA when Fitness is open and visible. Syncs only if the last one is older than the min interval.
    // force=true is the manual button: it skips that interval (down to MANUAL_SYNC_FLOOR_MS) but never a running sync
    // or a Garmin cooldown (429).
    async (req, reply) => {
      // Con otro reloj elegido no se llama a Garmin, aunque la clave siga guardada.
      const row = (await watchBrand(db, req.user.sub)) === 'garmin' ? await find(req.user.sub) : undefined;
      if (!row) return reply.code(404).send({ error: 'garmin_not_connected' });

      const next = nextSyncAt(row);
      const nextIso = next?.toISOString() ?? null;
      if (isSyncing(row)) return { started: false, reason: 'running' as const, nextSyncAt: nextIso };
      if (row.rateLimitedUntil && row.rateLimitedUntil > new Date()) return { started: false, reason: 'rate_limited' as const, nextSyncAt: nextIso };
      const due = req.body?.force ? (row.lastSyncAt ? new Date(row.lastSyncAt.getTime() + MANUAL_SYNC_FLOOR_MS) : null) : next;
      if (due && due > new Date()) return { started: false, reason: 'fresh' as const, nextSyncAt: due.toISOString() };

      // Runs in the background (a 30-day backfill takes ~1 min); the lease in syncIntegration prevents duplicates.
      void syncIntegration({ ...sync, db, log: req.log }, row).catch((err) => req.log.error({ err }, 'garmin sync failed'));
      return reply.code(202).send({ started: true, reason: 'started' as const, nextSyncAt: null });
    },
  );

  app.delete('/garmin', { schema: { tags: ['integrations'], response: { 204: z.null() } } }, async (req, reply) => {
    await db.delete(integrations).where(and(eq(integrations.userId, req.user.sub), eq(integrations.provider, 'garmin')));
    return reply.code(204).send(null);
  });
};
