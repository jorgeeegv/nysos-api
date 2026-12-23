import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../../../db/client.js';
import { userIdentities, users } from '../../../db/schema/index.js';
import { decryptSecret, encryptSecret, randomToken, sha256 } from '../../../lib/crypto.js';
import { familyOfToken, isActiveUser, issueRefreshToken } from '../service.js';
import type { AuthCookies } from '../cookies.js';
import type { OidcClaims, OidcProvider } from './provider.js';
import type { AccessControl } from '../../access/service.js';

/**
 * Inicio de sesión con Google (OpenID Connect, Authorization Code + PKCE + state + nonce).
 *
 * Flujo: /start → Google → /callback, que emite el mismo refresh token (cookie HttpOnly) que /auth/login y redirige
 * a la app; la app obtiene el access token con /auth/refresh como en cualquier arranque.
 * Entra una cuenta de Google ya vinculada (desde Ajustes o al aprobar su solicitud). Solo OWNER_EMAIL se vincula o crea
 * por email, y si Google es autoritativo para él (Gmail o Workspace): el email del resto de usuarios no está verificado y
 * lo puede haber escrito otra persona. Cualquier otra cuenta queda como solicitud que el administrador aprueba.
 */

const FLOW_TTL_MS = 10 * 60_000;
const LINK_TICKET_TTL_MS = 2 * 60_000;
/** iOS (PWA) a veces repite el callback con el mismo código desde el navegador integrado: se reutiliza el resultado. */
const REPLAY_TTL_MS = 2 * 60_000;

type Mode = 'login' | 'link';
interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  mode: Mode;
  userId?: string;
  exp: number;
}

export type GoogleError = 'expired' | 'cancelled' | 'google' | 'not_linked' | 'in_use' | 'pending' | 'rejected' | 'blocked';

const Err = z.object({ error: z.string() });

export const googleAuthRoutes: FastifyPluginAsyncZod<{
  db: Db;
  provider: OidcProvider;
  redirectUri: string;
  appOrigin: string;
  encryptionKey: string;
  cookies: AuthCookies;
  access: AccessControl;
}> = async (app, opts) => {
  const { db, provider, cookies } = opts;
  const seal = (data: object) => encryptSecret(JSON.stringify(data), opts.encryptionKey);
  const unseal = <T extends { exp: number }>(value: string | undefined): T | null => {
    if (!value) return null;
    try {
      const data = JSON.parse(decryptSecret(value, opts.encryptionKey)) as T;
      return data.exp > Date.now() ? data : null;
    } catch {
      return null;
    }
  };
  const appUrl = (path: string, params: Record<string, string> = {}) => {
    const url = new URL(path, opts.appOrigin);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.href;
  };
  const fail = (reply: FastifyReply, mode: Mode, error: GoogleError) =>
    reply.redirect(mode === 'link' ? appUrl('/cuenta', { google: error }) : appUrl('/', { auth_error: `google_${error}` }), 303);

  type LoginResult = { userId: string } | { error: GoogleError };
  const replays = new Map<string, { state: string; result: LoginResult; exp: number }>();
  const remember = (code: string, state: string, result: LoginResult) => {
    const now = Date.now();
    for (const [k, v] of replays) if (v.exp < now) replays.delete(k);
    if (replays.size > 100) replays.clear();
    replays.set(sha256(code), { state, result, exp: now + REPLAY_TTL_MS });
  };

  const startSession = async (req: FastifyRequest, reply: FastifyReply, userId: string) => {
    if (!(await isActiveUser(db, userId))) return fail(reply, 'login', 'blocked');
    const rt = await issueRefreshToken(db, userId, { userAgent: req.headers['user-agent'] });
    cookies.setRefresh(reply, rt.token, rt.expiresAt);
    return reply.redirect(appUrl('/'), 303);
  };

  /** Usuario para una cuenta de Google en modo login, o por qué no puede entrar. */
  const resolveLogin = async (claims: OidcClaims, userAgent: string | undefined): Promise<LoginResult> => {
    const [identity] = await db
      .select({ id: userIdentities.id, userId: userIdentities.userId })
      .from(userIdentities)
      .where(and(eq(userIdentities.provider, 'google'), eq(userIdentities.subject, claims.sub)));
    if (identity) {
      await db.update(userIdentities).set({ email: claims.email ?? null, lastLoginAt: new Date() }).where(eq(userIdentities.id, identity.id));
      return { userId: identity.userId };
    }
    // Google solo es autoritativo para el email de cuentas Gmail y Workspace; en el resto podría no ser del titular.
    const email = claims.email?.toLowerCase();
    const authoritative = claims.email_verified === true && !!email && (email.endsWith('@gmail.com') || !!claims.hd);
    // Al resto de usuarios no se les vincula por email: no está verificado. Sin OWNER_EMAIL (desarrollo) solo hay uno.
    if (authoritative && (!opts.access.ownerEmail || opts.access.isOwnerEmail(email))) {
      const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
      if (user) {
        const linked = await db
          .insert(userIdentities)
          .values({ userId: user.id, provider: 'google', subject: claims.sub, email, lastLoginAt: new Date() })
          .onConflictDoNothing()
          .returning({ id: userIdentities.id });
        // Si el usuario ya tenía otra cuenta de Google vinculada no se sustituye en silencio.
        return linked.length > 0 ? { userId: user.id } : { error: 'not_linked' };
      }
      // Alta del administrador con Google (sin contraseña; puede añadir una en Ajustes).
      if (opts.access.isOwnerEmail(email)) {
        const userId = await db.transaction(async (tx) => {
          const [created] = await tx.insert(users).values({ email, passwordHash: null }).returning({ id: users.id });
          await tx.insert(userIdentities).values({ userId: created!.id, provider: 'google', subject: claims.sub, email, lastLoginAt: new Date() });
          return created!.id;
        });
        return { userId };
      }
    }
    if (!opts.access.ownerEmail || !email || claims.email_verified !== true) return { error: 'not_linked' };
    // El email es de un usuario (o del administrador) pero Google no garantiza que sea la misma persona: no se pide acceso
    // en su nombre, porque aprobarlo parecería legítimo. Tiene que entrar con su contraseña y vincular Google.
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (taken || opts.access.isOwnerEmail(email)) return { error: 'not_linked' };
    const status = await opts.access.request({ email, subject: claims.sub, userAgent });
    return { error: status };
  };

  const linkIdentity = async (userId: string, claims: OidcClaims): Promise<GoogleError | null> => {
    const [owner] = await db
      .select({ userId: userIdentities.userId })
      .from(userIdentities)
      .where(and(eq(userIdentities.provider, 'google'), eq(userIdentities.subject, claims.sub)));
    if (owner && owner.userId !== userId) return 'in_use';
    await db.transaction(async (tx) => {
      await tx.delete(userIdentities).where(and(eq(userIdentities.userId, userId), eq(userIdentities.provider, 'google')));
      await tx.insert(userIdentities).values({ userId, provider: 'google', subject: claims.sub, email: claims.email?.toLowerCase() ?? null });
    });
    return null;
  };

  app.get(
    '/start',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: { tags: ['auth'], querystring: z.object({ ticket: z.string().max(2048).optional() }) },
    },
    async (req, reply) => {
      let flow: Flow = { state: randomToken(), nonce: randomToken(), verifier: randomToken(48), mode: 'login', exp: Date.now() + FLOW_TTL_MS };
      if (req.query.ticket) {
        const ticket = unseal<{ kind: string; userId: string; exp: number }>(req.query.ticket);
        // El ticket va en la URL: solo vale en el navegador que tiene abierta la sesión de quien lo pidió. Si no, un
        // enlace enviado a otra persona vincularía su Google a la cuenta del que lo envía.
        const session = await familyOfToken(db, cookies.readRefresh(req));
        if (ticket?.kind !== 'link' || session?.userId !== ticket.userId) return fail(reply, 'link', 'expired');
        flow = { ...flow, mode: 'link', userId: ticket.userId };
      }
      const codeChallenge = createHash('sha256').update(flow.verifier).digest('base64url');
      let url: URL;
      try {
        url = await provider.authorizationUrl({ state: flow.state, nonce: flow.nonce, codeChallenge, redirectUri: opts.redirectUri });
      } catch (err) {
        req.log.error({ err }, 'google discovery failed');
        return fail(reply, flow.mode, 'google');
      }
      cookies.setFlow(reply, seal(flow), FLOW_TTL_MS / 1000);
      return reply.redirect(url.href, 303);
    },
  );

  app.get(
    '/callback',
    {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['auth'],
        querystring: z.object({ code: z.string().max(2048).optional(), state: z.string().max(512).optional(), error: z.string().max(256).optional() }).loose(),
      },
    },
    async (req, reply) => {
      const flow = unseal<Flow>(cookies.readFlow(req));
      if (!flow) return fail(reply, 'login', 'expired');
      if (req.query.error) return fail(reply, flow.mode, 'cancelled');
      const { code, state } = req.query;
      if (!code || !state || state !== flow.state) return fail(reply, flow.mode, 'expired');

      const replay = replays.get(sha256(code));
      if (replay && replay.exp > Date.now() && replay.state === flow.state) {
        if (flow.mode === 'link') return reply.redirect(appUrl('/cuenta', { google: 'linked' }), 303);
        return 'userId' in replay.result ? startSession(req, reply, replay.result.userId) : fail(reply, 'login', replay.result.error);
      }

      // Google valida la redirect_uri registrada: la URL del canje es la pública, no la interna tras el proxy (/api recortado).
      const callbackUrl = new URL(opts.redirectUri);
      callbackUrl.search = new URL(req.url, 'http://internal').search;
      let claims: OidcClaims;
      try {
        claims = await provider.exchange({ callbackUrl, codeVerifier: flow.verifier, state: flow.state, nonce: flow.nonce });
      } catch (err) {
        req.log.warn({ err }, 'google code exchange failed');
        return fail(reply, flow.mode, 'google');
      }

      if (flow.mode === 'link' && flow.userId) {
        const error = await linkIdentity(flow.userId, claims);
        if (error) return fail(reply, 'link', error);
        remember(code, flow.state, { userId: flow.userId });
        return reply.redirect(appUrl('/cuenta', { google: 'linked' }), 303);
      }

      const result = await resolveLogin(claims, req.headers['user-agent']);
      remember(code, flow.state, result);
      if ('error' in result) return fail(reply, 'login', result.error);
      return startSession(req, reply, result.userId);
    },
  );

  app.get(
    '/identity',
    {
      onRequest: [app.authenticate],
      schema: { tags: ['auth'], response: { 200: z.object({ linked: z.boolean(), email: z.string().nullable() }), 401: Err } },
    },
    async (req) => {
      const [row] = await db
        .select({ email: userIdentities.email })
        .from(userIdentities)
        .where(and(eq(userIdentities.userId, req.user.sub), eq(userIdentities.provider, 'google')));
      return { linked: !!row, email: row?.email ?? null };
    },
  );

  /** La navegación a /start no lleva el access token: se pasa un ticket cifrado de un solo propósito y 2 minutos. */
  app.post(
    '/link',
    { onRequest: [app.authenticate], schema: { tags: ['auth'], response: { 200: z.object({ url: z.string() }), 401: Err } } },
    async (req) => {
      const ticket = seal({ kind: 'link', userId: req.user.sub, exp: Date.now() + LINK_TICKET_TTL_MS });
      return { url: `/api/auth/google/start?ticket=${encodeURIComponent(ticket)}` };
    },
  );

  app.delete(
    '/identity',
    { onRequest: [app.authenticate], schema: { tags: ['auth'], response: { 204: z.null(), 401: Err } } },
    async (req, reply) => {
      await db.delete(userIdentities).where(and(eq(userIdentities.userId, req.user.sub), eq(userIdentities.provider, 'google')));
      return reply.code(204).send(null);
    },
  );
};
