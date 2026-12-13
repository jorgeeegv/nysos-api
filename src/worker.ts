import { PgBoss } from 'pg-boss';
import pino from 'pino';
import { loadEnv, vapidFromEnv } from './config.js';
import { createDb } from './db/client.js';
import { dispatchSupplementReminders, SUPPLEMENT_REMINDERS_JOB } from './modules/reminders/push.js';

// Background jobs. Garmin no longer syncs on a schedule: the PWA triggers it when Fitness is open
// (POST /integrations/garmin/sync, at most every GARMIN_MIN_SYNC_HOURS).
const env = loadEnv();
const log = pino({ level: env.NODE_ENV === 'production' ? 'info' : 'debug' });
const boss = new PgBoss(env.DATABASE_URL);
boss.on('error', (err) => log.error(err));

const LEGACY_GARMIN_SYNC = 'garmin-sync';
const SUPPLEMENT_REMINDERS = SUPPLEMENT_REMINDERS_JOB;

await boss.start();
// pg-boss persists schedules in the database: remove the old 30-minute cron if it is still there.
await boss.unschedule(LEGACY_GARMIN_SYNC).catch(() => undefined);

const vapid = vapidFromEnv(env);
const { db, pool } = createDb(env.DATABASE_URL);
if (vapid) {
  await boss.createQueue(SUPPLEMENT_REMINDERS).catch(() => undefined);
  // Cada minuto; la lógica de "toca hoy" (zona horaria del usuario, una vez al día) está en schedule.ts.
  await boss.schedule(SUPPLEMENT_REMINDERS, '* * * * *', null, { tz: 'UTC' });
  await boss.work(SUPPLEMENT_REMINDERS, async () => {
    await dispatchSupplementReminders(db, vapid, env.APP_ORIGIN, log);
  });
  log.info('worker started: supplement reminders every minute');
} else {
  await boss.unschedule(SUPPLEMENT_REMINDERS).catch(() => undefined);
  log.warn('worker started without VAPID keys: supplement reminders disabled');
}

const shutdown = async () => {
  await boss.stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
