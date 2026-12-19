import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { integrations } from '../../db/schema/index.js';
import { encryptSecret } from '../../lib/crypto.js';
import { GarminError, GarminPersonalClient } from './garmin/client.js';
import { syncIntegration, type SyncDeps } from './garmin/sync.js';
import { applyEnvGarminKey, type EnvGarminKey } from './garmin/env-key.js';

const Status = z.object({
  connected: z.boolean(),
  keyExpiresAt: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  /** The key comes from Doppler (GARMIN_API_KEY): the PWA cannot change or remove it. */
  managedByDoppler: z.boolean(),
  /** A sync is running right now (the PWA polls while true). */
  syncing: z.boolean(),
  /** Earliest moment the PWA may trigger the next sync (min interval or Garmin cooldown). */
  nextSyncAt: z.string().nullable(),
});
const SyncTrigger = z.object({ started: z.boolean(), reason: z.enum(['started', 'fresh', 'running', 'rate_limited']), nextSyncAt: z.string().nullable() });
const ErrorBody = z.object({ error: z.string() });
/** Sincronización manual (botón de la PWA): se salta la espera mínima pero no baja de este suelo entre dos syncs. */
export const MANUAL_SYNC_FLOOR_MS = 2 * 60_000;

type Opts = {
  db: Db;
  sync: Omit<SyncDeps, 'db' | 'log'>;
  /** Minimum time between syncs; they only happen on demand from the PWA (Fitness open and visible). */
  minSyncIntervalMs: number;
  envKey?: EnvGarminKey | null;
};

export const integrationRoutes: FastifyPluginAsyncZod<Opts> = async (app, { db, sync, minSyncIntervalMs, envKey = null }) => {
  const managedByDoppler = Boolean(envKey);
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
    managedByDoppler,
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
        body: z.object({ apiKey: z.string().min(10).max(4096), keyExpiresOn: z.iso.date().nullable().default(null) }),
        response: { 202: Status, 400: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      if (managedByDoppler) return reply.code(409).send({ error: 'managed_by_doppler' });
      // Validate the key against Garmin before storing it.
      try {
        await new GarminPersonalClient(req.body.apiKey).getAccessToken();
      } catch (err) {
        return reply.code(400).send({ error: err instanceof GarminError ? err.message : 'Could not reach Garmin' });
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
      return reply.code(202).send({ connected: true, keyExpiresAt: row!.keyExpiresAt?.toISOString() ?? null, lastSyncAt: null, lastError: null, managedByDoppler, syncing: true, nextSyncAt: null });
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
      let row = await find(req.user.sub);
      if (!row && envKey) {
        // Key in Doppler but the user did not exist when the API started.
        await applyEnvGarminKey(db, sync.encryptionKey, envKey, req.log);
        row = await find(req.user.sub);
      }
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

  app.delete('/garmin', { schema: { tags: ['integrations'], response: { 204: z.null(), 409: ErrorBody } } }, async (req, reply) => {
    if (managedByDoppler) return reply.code(409).send({ error: 'managed_by_doppler' });
    await db.delete(integrations).where(and(eq(integrations.userId, req.user.sub), eq(integrations.provider, 'garmin')));
    return reply.code(204).send(null);
  });
};
