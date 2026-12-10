import { loadEnv } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { buildServer } from './server.js';
import { applyEnvGarminKey, envGarminKey } from './modules/integrations/garmin/env-key.js';

const env = loadEnv();
await runMigrations(env.DATABASE_URL);

const { db, pool } = createDb(env.DATABASE_URL);
const app = await buildServer(env, db);
// Only stores the key; the sync is triggered from the PWA (Fitness open, at most every GARMIN_MIN_SYNC_HOURS).
await applyEnvGarminKey(db, env.ENCRYPTION_KEY, envGarminKey(env), app.log);

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: env.PORT });
