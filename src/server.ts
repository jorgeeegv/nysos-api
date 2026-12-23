import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { googleFromEnv, vapidFromEnv, type Env } from './config.js';
import type { Db } from './db/client.js';
import { authPlugin } from './modules/auth/plugin.js';
import { authRoutes } from './modules/auth/routes.js';
import { authCookies } from './modules/auth/cookies.js';
import { errorHandler } from './lib/errors.js';
import { googleAuthRoutes } from './modules/auth/google/routes.js';
import { googleProvider, type OidcProvider } from './modules/auth/google/provider.js';
import { layoutRoutes } from './modules/layout/routes.js';
import { accountRoutes } from './modules/account/routes.js';
import { accessControl } from './modules/access/service.js';
import { accessRequestRoutes, userAdminRoutes } from './modules/access/routes.js';
import { financeRoutes } from './modules/finance/routes.js';
import { financeIngestRoutes } from './modules/finance/ingest.js';
import { goalRoutes } from './modules/goals/routes.js';
import { simulatorRoutes } from './modules/simulator/routes.js';
import type { SyncDeps } from './modules/integrations/garmin/sync.js';
import { watchIngestRoutes, watchRoutes } from './modules/integrations/watch/routes.js';
import { integrationRoutes } from './modules/integrations/routes.js';
import { appleHealthIngestRoutes, appleHealthRoutes } from './modules/integrations/apple-health/routes.js';
import { trainingRoutes } from './modules/training/routes.js';
import { reminderRoutes } from './modules/reminders/routes.js';

/** `deps` sustituye a los clientes reales de Google y Garmin (tests). */
export async function buildServer(env: Env, db: Db, deps: { googleProvider?: OidcProvider; garminClientFactory?: SyncDeps['clientFactory'] } = {}) {
  const app = Fastify({
    logger: {
      level: env.NODE_ENV === 'production' ? 'info' : 'debug',
      redact: ['req.headers.authorization', 'req.headers.cookie'],
      // Sin query string: en el login con Google lleva el código y el ticket de vinculación.
      serializers: { req: (req) => ({ method: req.method, url: req.url?.split('?')[0], host: req.host, remoteAddress: req.ip }) },
    },
    // Solo se cree X-Forwarded-For de proxies en red privada (Caddy): el cliente no puede inventarse la IP del rate limit.
    trustProxy: 'loopback, linklocal, uniquelocal',
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);

  await app.register(helmet);
  await app.register(cors, { origin: env.APP_ORIGIN, credentials: true });
  await app.register(cookie);
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
  // Datos privados por usuario: ninguna CDN ni proxy intermedio (p. ej. AWS Amplify/CloudFront) debe cachearlos.
  app.addHook('onSend', async (_req, reply) => {
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
  });
  await app.register(swagger, {
    openapi: { openapi: '3.1.0', info: { title: 'Cultus API', version: '0.1.0' } },
    transform: jsonSchemaTransform,
  });
  if (env.NODE_ENV !== 'production') await app.register(swaggerUi, { routePrefix: '/docs' });
  await app.register(authPlugin, { secret: env.JWT_SECRET, db });

  app.get('/health', { schema: { hide: true } }, async () => {
    await db.execute(sql`select 1`);
    return { status: 'ok' };
  });

  const vapid = vapidFromEnv(env);
  const access = accessControl(db, { ownerEmail: env.OWNER_EMAIL, vapid, appOrigin: env.APP_ORIGIN, log: app.log });
  if (env.NODE_ENV === 'production' && !env.OWNER_EMAIL) app.log.warn('OWNER_EMAIL missing: no administrator, access requests are disabled');
  const cookies = authCookies(env.NODE_ENV === 'production');
  await app.register(authRoutes, { prefix: '/auth', db, allowSignup: env.ALLOW_SIGNUP, cookies, access });
  const google = googleFromEnv(env);
  app.get('/auth/providers', { schema: { tags: ['auth'], response: { 200: z.object({ google: z.boolean() }) } } }, async () => ({ google: !!google }));
  if (google) {
    await app.register(googleAuthRoutes, {
      prefix: '/auth/google',
      db,
      provider: deps.googleProvider ?? googleProvider(google),
      redirectUri: google.redirectUri,
      appOrigin: env.APP_ORIGIN,
      encryptionKey: env.ENCRYPTION_KEY,
      cookies,
      access,
    });
  }
  await app.register(accountRoutes, { prefix: '/account', db, access, cookies, dataDir: env.DATA_DIR });
  await app.register(layoutRoutes, { prefix: '/account/layout', db });
  await app.register(accessRequestRoutes, { prefix: '/account/access-requests', db, access });
  await app.register(userAdminRoutes, { prefix: '/account/users', db, access, dataDir: env.DATA_DIR });
  const notifier = { db, vapid, appOrigin: env.APP_ORIGIN, log: app.log };
  await app.register(financeRoutes, { prefix: '/finance', db, notifier });
  // Fuera del hook de sesión: lo llaman los Atajos de iOS con su propio token.
  await app.register(financeIngestRoutes, { prefix: '/finance', db, notifier, timeZone: env.TZ });
  await app.register(goalRoutes, { prefix: '/goals', db });
  await app.register(simulatorRoutes, { prefix: '/simulator' });
  await app.register(integrationRoutes, {
    prefix: '/integrations',
    db,
    sync: { encryptionKey: env.ENCRYPTION_KEY, timeZone: env.TZ, dataDir: env.DATA_DIR, clientFactory: deps.garminClientFactory },
    minSyncIntervalMs: env.GARMIN_MIN_SYNC_HOURS * 3600_000,
  });
  await app.register(appleHealthRoutes, { prefix: '/integrations/apple-health', db });
  // Fuera del hook de sesión: lo llama el Atajo de iOS con su propio token.
  await app.register(appleHealthIngestRoutes, { prefix: '/integrations/apple-health', db });
  await app.register(watchRoutes, { prefix: '/integrations/watch', db });
  // Fuera del hook de sesión: lo llama el Atajo de iOS con su propio token.
  await app.register(watchIngestRoutes, { prefix: '/integrations/watch', db, timeZone: env.TZ });
  await app.register(trainingRoutes, { prefix: '/training', db });
  await app.register(reminderRoutes, { prefix: '/reminders', db, vapid, appOrigin: env.APP_ORIGIN });

  return app;
}
