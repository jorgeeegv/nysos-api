import { loadEnv } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { buildServer } from './server.js';
import { applyEnvGarminKey, envGarminKey } from './modules/integrations/garmin/env-key.js';
import { syncGarmin } from './modules/integrations/garmin/sync.js';

const env = loadEnv();
await runMigrations(env.DATABASE_URL);

const { db, pool } = createDb(env.DATABASE_URL);
const app = await buildServer(env, db);
if ((await applyEnvGarminKey(db, env.ENCRYPTION_KEY, envGarminKey(env), app.log)) === 'updated') {
  // New or rotated key from Doppler: import now instead of waiting for the worker (every 30 min).
  void syncGarmin({ db, encryptionKey: env.ENCRYPTION_KEY, timeZone: env.TZ, dataDir: env.DATA_DIR, log: app.log }).catch((err) =>
    app.log.error({ err }, 'garmin sync after Doppler key failed'),
  );
}

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: env.PORT });
