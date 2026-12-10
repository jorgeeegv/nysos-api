import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { fileURLToPath } from 'node:url';
import { createDb } from './client.js';
import { loadEnv } from '../config.js';

export async function runMigrations(databaseUrl: string) {
  const { db, pool } = createDb(databaseUrl);
  const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url));
  await migrate(db, { migrationsFolder });
  await pool.end();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = loadEnv();
  await runMigrations(env.DATABASE_URL);
  console.log('Migrations applied');
}
