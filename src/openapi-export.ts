// Prints the OpenAPI document without a database (used by nysos-app codegen).
import { buildServer } from './server.js';
import type { Env } from './config.js';
import type { Db } from './db/client.js';

const env = {
  NODE_ENV: 'test',
  PORT: 0,
  DATABASE_URL: 'postgres://unused',
  ENCRYPTION_KEY: '0'.repeat(64),
  JWT_SECRET: 'x'.repeat(32),
  APP_ORIGIN: 'http://localhost:5173',
  RP_ID: 'localhost',
  RP_NAME: 'Cultus',
  TZ: 'Europe/Madrid',
  ALLOW_SIGNUP: false,
  GARMIN_MIN_SYNC_HOURS: 3,
  // Valores ficticios para que las rutas de Google entren en el documento (el discovery es perezoso: no hay red).
  GOOGLE_CLIENT_ID: 'openapi.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'not-a-secret',
} satisfies Env;

const app = await buildServer(env, {} as Db);
await app.ready();
process.stdout.write(JSON.stringify(app.swagger(), null, 2));
await app.close();
