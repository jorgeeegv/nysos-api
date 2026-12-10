import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { integrations } from '../../db/schema/index.js';
import { encryptSecret } from '../../lib/crypto.js';
import { GarminError, GarminPersonalClient } from './garmin/client.js';
import { syncIntegration, type SyncDeps } from './garmin/sync.js';

const Status = z.object({
  connected: z.boolean(),
  keyExpiresAt: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  lastError: z.string().nullable(),
  /** The key comes from Doppler (GARMIN_API_KEY): the PWA cannot change or remove it. */
  managedByDoppler: z.boolean(),
});
const SyncResult = z.object({ days: z.number(), activities: z.number(), files: z.number(), error: z.string().optional() });
const ErrorBody = z.object({ error: z.string() });

type Opts = { db: Db; sync: Omit<SyncDeps, 'db' | 'log'>; managedByDoppler?: boolean };

export const integrationRoutes: FastifyPluginAsyncZod<Opts> = async (app, { db, sync, managedByDoppler = false }) => {
  app.addHook('onRequest', app.authenticate);

  const find = async (userId: string) =>
    (await db.select().from(integrations).where(and(eq(integrations.userId, userId), eq(integrations.provider, 'garmin'))))[0];

  app.get('/garmin', { schema: { tags: ['integrations'], response: { 200: Status } } }, async (req) => {
    const row = await find(req.user.sub);
    return {
      connected: Boolean(row),
      keyExpiresAt: row?.keyExpiresAt?.toISOString() ?? null,
      lastSyncAt: row?.lastSyncAt?.toISOString() ?? null,
      lastError: row?.lastError ?? null,
      managedByDoppler,
    };
  });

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
      return reply.code(202).send({ connected: true, keyExpiresAt: row!.keyExpiresAt?.toISOString() ?? null, lastSyncAt: null, lastError: null, managedByDoppler });
    },
  );

  app.post(
    '/garmin/sync',
    {
      config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
      schema: { tags: ['integrations'], body: z.object({ days: z.number().int().min(1).max(90).optional() }).optional(), response: { 200: SyncResult, 404: ErrorBody } },
    },
    async (req, reply) => {
      const row = await find(req.user.sub);
      if (!row) return reply.code(404).send({ error: 'garmin_not_connected' });
      const r = await syncIntegration({ ...sync, db, log: req.log }, row, { backfillDays: req.body?.days });
      return { days: r.days, activities: r.activities, files: r.files, ...(r.error ? { error: r.error } : {}) };
    },
  );

  app.delete('/garmin', { schema: { tags: ['integrations'], response: { 204: z.null(), 409: ErrorBody } } }, async (req, reply) => {
    if (managedByDoppler) return reply.code(409).send({ error: 'managed_by_doppler' });
    await db.delete(integrations).where(and(eq(integrations.userId, req.user.sub), eq(integrations.provider, 'garmin')));
    return reply.code(204).send(null);
  });
};
