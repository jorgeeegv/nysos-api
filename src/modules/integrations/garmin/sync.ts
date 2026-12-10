import { and, eq, isNull } from 'drizzle-orm';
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

export async function syncIntegration(deps: SyncDeps, row: typeof integrations.$inferSelect, opts: { backfillDays?: number } = {}): Promise<SyncResult> {
  const { db, log } = deps;
  const client = (deps.clientFactory ?? ((k) => new GarminPersonalClient(k)))(decryptSecret(row.secretEnc, deps.encryptionKey));
  const today = isoDateInTz(new Date(), deps.timeZone);
  const span = opts.backfillDays ?? (row.lastSyncAt ? INCREMENTAL_DAYS : BACKFILL_DAYS);
  const from = addDays(today, -(span - 1));
  const result: SyncResult = { integrationId: row.id, days: 0, activities: 0, files: 0 };

  try {
    for (const day of dateRange(from, today)) {
      const [summary, sleep, hrv] = await Promise.all([
        client.userSummary(day),
        client.dailySleep(day).catch(() => null),
        client.dailyHrv(day).catch(() => null),
      ]);
      const values = mapDailyHealth(summary, sleep, hrv);
      await db
        .insert(dailyHealth)
        .values({ userId: row.userId, day, ...values })
        .onConflictDoUpdate({ target: [dailyHealth.userId, dailyHealth.day], set: { ...values, updatedAt: new Date() } });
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
      await mkdir(dir, { recursive: true });
      for (const a of missing) {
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

    await db.update(integrations).set({ lastSyncAt: new Date(), lastError: null }).where(eq(integrations.id, row.id));
    log.info({ ...result }, 'garmin sync ok');
  } catch (err) {
    result.error = err instanceof GarminError ? err.message : 'Unexpected error during Garmin sync';
    await db.update(integrations).set({ lastError: result.error }).where(eq(integrations.id, row.id));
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
