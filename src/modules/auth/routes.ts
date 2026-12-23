import { z } from 'zod';
import { count, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { users } from '../../db/schema/index.js';
import type { AccessControl } from '../access/service.js';
import { sameOriginOnly, type AuthCookies } from './cookies.js';
import { AuthError, hashPassword, issueRefreshToken, revokeFamilyByToken, rotateRefreshToken, verifyCredentials } from './service.js';

/** Fallos de contraseña por cuenta, vengan de la IP que vengan. Google y las sesiones abiertas no se ven afectadas. */
const LOGIN_FAILURES = { max: 10, timeWindow: '15 minutes' };
const Credentials = z.object({ email: z.email(), password: z.string().min(12).max(256) });
// El login no valida formato: solo comprueba credenciales (el registro sí exige email y 12+ caracteres).
const LoginBody = z.object({ email: z.string().min(1).max(320), password: z.string().min(1).max(256) });
const TokenResponse = z.object({ accessToken: z.string() });

export const authRoutes: FastifyPluginAsyncZod<{ db: Db; allowSignup: boolean; cookies: AuthCookies; access: AccessControl }> = async (app, opts) => {
  const { db, cookies } = opts;
  const loginFailures = app.createRateLimit({ ...LOGIN_FAILURES, keyGenerator: (req) => `login:${(req.body as z.infer<typeof LoginBody>).email.toLowerCase()}` });

  /**
   * Alta con contraseña: solo el primer usuario de la instalación, con ALLOW_SIGNUP y, si hay OWNER_EMAIL, ese email.
   * El email no se verifica, así que nadie más entra ni pide acceso por aquí: el resto usa Google.
   */
  app.post(
    '/register',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['auth'],
        body: Credentials,
        response: { 201: TokenResponse, 403: z.object({ error: z.string() }) },
      },
    },
    async (req, reply) => {
      const email = req.body.email.toLowerCase();
      const { access } = opts;
      const [{ value: existing } = { value: 0 }] = await db.select({ value: count() }).from(users);
      if (!opts.allowSignup || existing > 0 || (access.ownerEmail && !access.isOwnerEmail(email))) return reply.code(403).send({ error: 'signup_disabled' });

      const [user] = await db.insert(users).values({ email, passwordHash: await hashPassword(req.body.password) }).returning();
      const rt = await issueRefreshToken(db, user!.id, { userAgent: req.headers['user-agent'] });
      cookies.setRefresh(reply, rt.token, rt.expiresAt);
      return reply.code(201).send({ accessToken: app.jwt.sign({ sub: user!.id }) });
    },
  );

  app.post(
    '/login',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: { tags: ['auth'], body: LoginBody, response: { 200: TokenResponse, 401: z.object({ error: z.string() }), 403: z.object({ error: z.string() }), 429: z.object({ error: z.string() }) } },
    },
    async (req, reply) => {
      // Se reserva el intento antes de comprobar y se devuelve si acierta: una ráfaga en paralelo no se cuela.
      const limit = await loginFailures(req);
      if (!limit.isAllowed && limit.isExceeded) return reply.code(429).header('retry-after', limit.ttlInSeconds).send({ error: 'too_many_attempts' });
      try {
        const user = await verifyCredentials(db, req.body.email, req.body.password);
        await loginFailures(req, { refund: true });
        if (user.blockedAt) return reply.code(403).send({ error: 'blocked' });
        const rt = await issueRefreshToken(db, user.id, { userAgent: req.headers['user-agent'] });
        cookies.setRefresh(reply, rt.token, rt.expiresAt);
        return { accessToken: app.jwt.sign({ sub: user.id }) };
      } catch (err) {
        if (err instanceof AuthError) return reply.code(401).send({ error: 'invalid_credentials' });
        throw err;
      }
    },
  );

  app.post(
    '/refresh',
    { onRequest: [sameOriginOnly], schema: { tags: ['auth'], response: { 200: TokenResponse, 401: z.object({ error: z.string() }), 403: z.object({ error: z.string() }) } } },
    async (req, reply) => {
      const token = cookies.readRefresh(req);
      if (!token) return reply.code(401).send({ error: 'no_refresh' });
      try {
        const next = await rotateRefreshToken(db, token, req.headers['user-agent']);
        cookies.setRefresh(reply, next.token, next.expiresAt);
        return { accessToken: app.jwt.sign({ sub: next.userId }) };
      } catch (err) {
        if (err instanceof AuthError) {
          cookies.clearRefresh(reply);
          return reply.code(401).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  app.post('/logout', { onRequest: [sameOriginOnly], schema: { tags: ['auth'] } }, async (req, reply) => {
    const token = cookies.readRefresh(req);
    if (token) await revokeFamilyByToken(db, token);
    cookies.clearRefresh(reply);
    return reply.code(204).send();
  });

  app.get(
    '/me',
    {
      onRequest: [app.authenticate],
      schema: { tags: ['auth'], response: { 200: z.object({ id: z.string(), email: z.string() }), 401: z.object({ error: z.string() }) } },
    },
    async (req, reply) => {
      const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, req.user.sub));
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      return user;
    },
  );
};
