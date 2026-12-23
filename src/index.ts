import { loadEnv } from './config.js';
import { createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { buildServer } from './server.js';

const env = loadEnv();
await runMigrations(env.DATABASE_URL);

const { db, pool } = createDb(env.DATABASE_URL);
const app = await buildServer(env, db);

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: env.PORT });
