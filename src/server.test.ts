import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server.js';
import type { Db } from './db/client.js';
import type { Env } from './config.js';

// Sin BD: solo comprueba cabeceras globales. La API puede quedar detrás de una CDN (Amplify/CloudFront).
describe('cabeceras de caché', () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    const env = {
      NODE_ENV: 'test',
      PORT: 0,
      DATABASE_URL: 'postgres://invalid',
      ENCRYPTION_KEY: '0'.repeat(64),
      JWT_SECRET: 'test-only-not-a-secret-test-only-not-a-secret',
      APP_ORIGIN: 'http://localhost:5173',
      RP_ID: 'localhost',
      RP_NAME: "NySo's",
      TZ: 'Europe/Madrid',
      ALLOW_SIGNUP: false,
      GARMIN_MIN_SYNC_HOURS: 3,
    } satisfies Env;
    app = await buildServer(env, {} as Db);
  });
  afterAll(() => app.close());

  it('marca toda respuesta como no cacheable', async () => {
    const res = await app.inject({ method: 'GET', url: '/finance/accounts' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
