import { z } from 'zod';
import { count, eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply } from 'fastify';
import type { Db } from '../../db/client.js';
import { users } from '../../db/schema/index.js';
import type { AccessControl } from '../access/service.js';
import { AuthError, hashPassword, issueRefreshToken, revokeFamilyByToken, rotateRefreshToken, verifyCredentials } from './service.js';

export const REFRESH_COOKIE = 'nysos_rt';
const COOKIE = REFRESH_COOKIE;
const Credentials = z.object({ email: z.email(), password: z.string().min(12).max(256) });
// El login no valida formato: solo comprueba credenciales (el registro sí exige email y 12+ caracteres).
const LoginBody = z.object({ email: z.string().min(1).max(320), password: z.string().min(1).max(256) });
const TokenResponse = z.object({ accessToken: z.string() });

export const authRoutes: FastifyPluginAsyncZod<{ db: Db; allowSignup: boolean; secureCookies: boolean; access: AccessControl }> = async (app, opts) => {
  const { db } = opts;

  const setRefreshCookie = (reply: FastifyReply, token: string, expires: Date) =>
    reply.setCookie(COOKIE, token, {
      httpOnly: true,
      secure: opts.secureCookies,
      sameSite: 'strict',
      path: '/',
      expires,
    });

  /**
   * Alta. Con OWNER_EMAIL solo ese email crea usuario; cualquier otro queda como solicitud de acceso (202) que el
   * administrador aprueba en Ajustes. Sin OWNER_EMAIL (desarrollo): ALLOW_SIGNUP y solo el primer usuario.
   */
  app.post(
    '/register',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['auth'],
        body: Credentials,
        response: { 201: TokenResponse, 202: z.object({ status: z.enum(['pending', 'rejected']) }), 403: z.object({ error: z.string() }) },
      },
    },
    async (req, reply) => {
      const email = req.body.email.toLowerCase();
      const { access } = opts;
      if (access.ownerEmail) {
        if (!access.isOwnerEmail(email)) {
          const status = await access.request({ method: 'password', email, passwordHash: await hashPassword(req.body.password), userAgent: req.headers['user-agent'] });
          return reply.code(202).send({ status });
        }
        const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
        if (taken) return reply.code(403).send({ error: 'signup_disabled' });
      } else {
        const [{ value: existing } = { value: 0 }] = await db.select({ value: count() }).from(users);
        if (!opts.allowSignup || existing > 0) return reply.code(403).send({ error: 'signup_disabled' });
      }

      const [user] = await db.insert(users).values({ email, passwordHash: await hashPassword(req.body.password) }).returning();
      const rt = await issueRefreshToken(db, user!.id, { userAgent: req.headers['user-agent'] });
      setRefreshCookie(reply, rt.token, rt.expiresAt);
      return reply.code(201).send({ accessToken: app.jwt.sign({ sub: user!.id }) });
    },
  );

  app.post(
    '/login',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: { tags: ['auth'], body: LoginBody, response: { 200: TokenResponse, 401: z.object({ error: z.string() }) } },
    },
    async (req, reply) => {
      try {
        const user = await verifyCredentials(db, req.body.email, req.body.password);
        const rt = await issueRefreshToken(db, user.id, { userAgent: req.headers['user-agent'] });
        setRefreshCookie(reply, rt.token, rt.expiresAt);
        return { accessToken: app.jwt.sign({ sub: user.id }) };
      } catch (err) {
        if (err instanceof AuthError) return reply.code(401).send({ error: 'invalid_credentials' });
        throw err;
      }
    },
  );

  app.post(
    '/refresh',
    { schema: { tags: ['auth'], response: { 200: TokenResponse, 401: z.object({ error: z.string() }) } } },
    async (req, reply) => {
      const token = req.cookies[COOKIE];
      if (!token) return reply.code(401).send({ error: 'no_refresh' });
      try {
        const next = await rotateRefreshToken(db, token, req.headers['user-agent']);
        setRefreshCookie(reply, next.token, next.expiresAt);
        return { accessToken: app.jwt.sign({ sub: next.userId }) };
      } catch (err) {
        if (err instanceof AuthError) {
          reply.clearCookie(COOKIE, { path: '/' });
          return reply.code(401).send({ error: err.message });
        }
        throw err;
      }
    },
  );

  app.post('/logout', { schema: { tags: ['auth'] } }, async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await revokeFamilyByToken(db, token);
    reply.clearCookie(COOKIE, { path: '/' });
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
