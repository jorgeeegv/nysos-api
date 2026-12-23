import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../../../db/client.js';
import { activities, dailyHealth, integrations } from '../../../db/schema/index.js';
import { decryptSecret } from '../../../lib/crypto.js';
import { addDays, dateRange, isoDateInTz } from '../../../lib/dates.js';
import { GarminError, GarminPersonalClient } from './client.js';
import { mapActivity, mapDailyHealth } from './mappers.js';

export interface SyncDeps {
  db: Db;
  encryptionKey: string;
  timeZone: string;
  /** Where original activity files (ZIP with .FIT) are stored. Skipped when undefined. */
  dataDir?: string;
  log: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
  clientFactory?: (apiKey: string) => GarminPersonalClient;
}

export interface SyncResult {
  integrationId: string;
  days: number;
  activities: number;
  files: number;
  /** Activity files that could not be downloaded this run (retried on the next sync). */
  filesFailed?: number;
  error?: string;
}

const BACKFILL_DAYS = 30;
const INCREMENTAL_DAYS = 3; // Garmin keeps updating the last days (late syncs, sleep scored next morning)
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LEASE_MS = 15 * 60 * 1000; // longer than a 30-day backfill; expires on its own if the process dies
const DEFAULT_COOLDOWN_MS = 60 * 60 * 1000; // Garmin does not publish limits: 1 h when it sends no Retry-After
/** Optional calls (sleep, HRV) may 404 on days without data, but a 429 must stop the run. */
const optional = <T>(p: Promise<T>) => p.catch((err) => (err instanceof GarminError && err.status === 429 ? Promise.reject(err) : null));

export async function syncIntegration(deps: SyncDeps, row: typeof integrations.$inferSelect, opts: { backfillDays?: number } = {}): Promise<SyncResult> {
  const { db, log } = deps;
  const result: SyncResult = { integrationId: row.id, days: 0, activities: 0, files: 0 };

  // Atomic lease: one sync per integration at a time, and none while Garmin's cooldown lasts.
  const now = new Date();
  const [claimed] = await db
    .update(integrations)
    .set({ syncLockedUntil: new Date(now.getTime() + LEASE_MS) })
    .where(
      and(
        eq(integrations.id, row.id),
        or(isNull(integrations.syncLockedUntil), lt(integrations.syncLockedUntil, now)),
        or(isNull(integrations.rateLimitedUntil), lt(integrations.rateLimitedUntil, now)),
      ),
    )
    .returning({ rateLimitedUntil: integrations.rateLimitedUntil });
  if (!claimed) {
    const [cur] = await db.select({ until: integrations.rateLimitedUntil }).from(integrations).where(eq(integrations.id, row.id));
    result.error =
      cur?.until && cur.until > now ? `Rate limited by Garmin until ${cur.until.toISOString()}` : 'A Garmin sync is already running';
    log.info({ integration: row.id, reason: result.error }, 'garmin sync skipped');
    return result;
  }

  const client = (deps.clientFactory ?? ((k) => new GarminPersonalClient(k)))(decryptSecret(row.secretEnc, deps.encryptionKey));
  const today = isoDateInTz(new Date(), deps.timeZone);
  const span = opts.backfillDays ?? (row.lastSyncAt ? INCREMENTAL_DAYS : BACKFILL_DAYS);
  const from = addDays(today, -(span - 1));

  try {
    for (const day of dateRange(from, today)) {
      const [summary, sleep, hrv] = await Promise.all([
        client.userSummary(day),
        optional(client.dailySleep(day)),
        optional(client.dailyHrv(day)),
      ]);
      const values = mapDailyHealth(summary, sleep, hrv);
      await db
        .insert(dailyHealth)
        .values({ userId: row.userId, day, ...values })
        .onConflictDoUpdate({ target: [dailyHealth.userId, dailyHealth.day], set: { ...values, updatedAt: new Date() },
          // Al volver de Xiaomi a Garmin, los días pasados que registró el Xiaomi se conservan.
          setWhere: day === today ? undefined : sql`${dailyHealth.raw} ->> 'source' is distinct from 'xiaomi'`,
        });
      result.days++;
      await pause(200);
    }

    const list = (await client.searchActivities(from, today)) ?? [];
    for (const raw of list) {
      const mapped = mapActivity(raw);
      if (!mapped) continue;
      await db
        .insert(activities)
        .values({ userId: row.userId, source: 'garmin', ...mapped })
        .onConflictDoUpdate({ target: [activities.userId, activities.source, activities.externalId], set: mapped });
      result.activities++;
    }

    if (deps.dataDir) {
      const missing = await db
        .select({ id: activities.id, externalId: activities.externalId })
        .from(activities)
        .where(and(eq(activities.userId, row.userId), eq(activities.source, 'garmin'), isNull(activities.fitPath)))
        .limit(20);
      const dir = join(deps.dataDir, 'garmin', row.userId);
      // Sin carpeta escribible no se guardan los .FIT, pero salud y actividades ya están en la BD: no se aborta.
      const writable = await mkdir(dir, { recursive: true }).then(
        () => true,
        (err: unknown) => {
          log.warn({ dir, err }, 'garmin activity files disabled: DATA_DIR is not writable');
          return false;
        },
      );
      for (const a of writable ? missing : []) {
        // A file that fails must not abort the sync: health data and activities are already stored.
        try {
          const path = join(dir, `${a.externalId}.zip`);
          await writeFile(path, await client.downloadActivity(a.externalId));
          await db.update(activities).set({ fitPath: path }).where(eq(activities.id, a.id));
          result.files++;
        } catch (err) {
          if (!(err instanceof GarminError)) throw err;
          if (err.status === 429) throw err; // rate limited: stop and retry next run
          result.filesFailed = (result.filesFailed ?? 0) + 1;
          log.warn({ activity: a.externalId, err: err.message }, 'garmin activity file download failed; will retry next sync');
        }
        await pause(500);
      }
    }

    await db.update(integrations).set({ lastSyncAt: new Date(), lastError: null, syncLockedUntil: null }).where(eq(integrations.id, row.id));
    log.info({ ...result }, 'garmin sync ok');
  } catch (err) {
    result.error = err instanceof GarminError ? err.message : 'Unexpected error during Garmin sync';
    const rateLimitedUntil =
      err instanceof GarminError && err.status === 429 ? new Date(Date.now() + (err.retryAfterMs ?? DEFAULT_COOLDOWN_MS)) : null;
    if (rateLimitedUntil) result.error = `Rate limited by Garmin until ${rateLimitedUntil.toISOString()}`;
    await db.update(integrations).set({ lastError: result.error, syncLockedUntil: null, rateLimitedUntil }).where(eq(integrations.id, row.id));
    log.warn({ integration: row.id, err }, 'garmin sync failed');
    if (!(err instanceof GarminError)) throw err;
  }
  return result;
}

/** Scheduled job: syncs every Garmin integration. Stops early on rate limiting. */
export async function syncGarmin(deps: SyncDeps) {
  const rows = await deps.db.select().from(integrations).where(eq(integrations.provider, 'garmin'));
  for (const row of rows) {
    const r = await syncIntegration(deps, row);
    if (r.error?.includes('Rate limited')) break;
  }
}
