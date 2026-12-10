import { runMigrations } from '../db/migrate.js';

export default async function setup() {
  if (process.env.DATABASE_URL) await runMigrations(process.env.DATABASE_URL);
}
