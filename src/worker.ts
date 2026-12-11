import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { loadEnv } from './config.js';

// Background jobs. Garmin no longer syncs on a schedule: the PWA triggers it when Fitness is open
// (POST /integrations/garmin/sync, at most every GARMIN_MIN_SYNC_HOURS). This process stays for future jobs.
const env = loadEnv();
const log = pino({ level: env.NODE_ENV === 'production' ? 'info' : 'debug' });
const boss = new PgBoss(env.DATABASE_URL);
boss.on('error', (err) => log.error(err));

const LEGACY_GARMIN_SYNC = 'garmin-sync';

await boss.start();
// pg-boss persists schedules in the database: remove the old 30-minute cron if it is still there.
await boss.unschedule(LEGACY_GARMIN_SYNC).catch(() => undefined);
log.info('worker started (no scheduled Garmin sync)');

const shutdown = async () => {
  await boss.stop();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
