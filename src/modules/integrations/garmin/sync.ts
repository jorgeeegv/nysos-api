import { and, eq } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { integrations } from '../../../db/schema/index.js';
import { decryptSecret } from '../../../lib/crypto.js';
import { GarminError, GarminPersonalClient } from './client.js';

export interface SyncDeps {
  db: Db;
  encryptionKey: string;
  log: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
}

/**
 * Pulls new data for every Garmin integration.
 * F2 TODO: map the Personal API Swagger endpoints (daily summaries, activities, .FIT files)
 * and upsert into daily_health / activities / activity_samples (idempotent on unique keys).
 */
export async function syncGarmin({ db, encryptionKey, log }: SyncDeps) {
  const rows = await db.select().from(integrations).where(eq(integrations.provider, 'garmin'));

  for (const row of rows) {
    try {
      const client = new GarminPersonalClient(decryptSecret(row.secretEnc, encryptionKey));
      await client.getAccessToken();
      // Data endpoints are wired in phase F2.
      await db
        .update(integrations)
        .set({ lastSyncAt: new Date(), lastError: null })
        .where(and(eq(integrations.id, row.id)));
      log.info({ integration: row.id }, 'garmin sync ok');
    } catch (err) {
      const message = err instanceof GarminError ? err.message : 'Unexpected error';
      await db.update(integrations).set({ lastError: message }).where(eq(integrations.id, row.id));
      log.warn({ integration: row.id, err }, 'garmin sync failed');
      if (err instanceof GarminError && err.status === 429) break; // back off for the whole run
    }
  }
}
