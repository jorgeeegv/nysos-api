import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { loadEnv } from './config.js';
import { createDb } from './db/client.js';
import { syncGarmin } from './modules/integrations/garmin/sync.js';
import { applyEnvGarminKey, envGarminKey } from './modules/integrations/garmin/env-key.js';

const env = loadEnv();
const log = pino({ level: env.NODE_ENV === 'production' ? 'info' : 'debug' });
const { db, pool } = createDb(env.DATABASE_URL);
const boss = new PgBoss(env.DATABASE_URL);
boss.on('error', (err) => log.error(err));

const GARMIN_SYNC = 'garmin-sync';

await boss.start();
await boss.createQueue(GARMIN_SYNC);
await boss.schedule(GARMIN_SYNC, '*/30 * * * *', null, { tz: env.TZ });
await boss.work(GARMIN_SYNC, async () => {
  // Re-applied each run: picks up a key rotated in Doppler (after restart) or a user created after boot.
  await applyEnvGarminKey(db, env.ENCRYPTION_KEY, envGarminKey(env), log);
  return syncGarmin({ db, encryptionKey: env.ENCRYPTION_KEY, timeZone: env.TZ, dataDir: env.DATA_DIR, log });
});
log.info('worker started');

const shutdown = async () => {
  await boss.stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
