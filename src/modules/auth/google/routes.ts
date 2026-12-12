import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../../../db/client.js';
import { userIdentities, users } from '../../../db/schema/index.js';
import { decryptSecret, encryptSecret, randomToken, sha256 } from '../../../lib/crypto.js';
import { issueRefreshToken } from '../service.js';
import type { OidcClaims, OidcProvider } from './provider.js';

/**
 * Inicio de sesión con Google (OpenID Connect, Authorization Code + PKCE + state + nonce).
 *
 * Flujo: /start → Google → /callback, que emite el mismo refresh token (cookie HttpOnly) que /auth/login y redirige
 * a la app; la app obtiene el access token con /auth/refresh como en cualquier arranque.
 * No hay alta con Google: solo entra una cuenta de Google ya vinculada (desde Ajustes) o cuyo email verificado
 * coincide con el del usuario y Google es autoritativo para él (Gmail o Google Workspace).
 */

const FLOW_COOKIE = 'nysos_oidc';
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

export type GoogleError = 'expired' | 'cancelled' | 'google' | 'not_linked' | 'in_use';

const Err = z.object({ error: z.string() });

export const googleAuthRoutes: FastifyPluginAsyncZod<{
  db: Db;
  provider: OidcProvider;
  redirectUri: string;
  appOrigin: string;
  encryptionKey: string;
  secureCookies: boolean;
  refreshCookie: string;
}> = async (app, opts) => {
  const { db, provider } = opts;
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
    reply.redirect(mode === 'link' ? appUrl('/ajustes', { google: error }) : appUrl('/', { auth_error: `google_${error}` }), 303);

  const replays = new Map<string, { state: string; userId: string | null; exp: number }>();
  const remember = (code: string, state: string, userId: string | null) => {
    const now = Date.now();
    for (const [k, v] of replays) if (v.exp < now) replays.delete(k);
    if (replays.size > 100) replays.clear();
    replays.set(sha256(code), { state, userId, exp: now + REPLAY_TTL_MS });
  };

  const startSession = async (req: FastifyRequest, reply: FastifyReply, userId: string) => {
    const rt = await issueRefreshToken(db, userId, { userAgent: req.headers['user-agent'] });
    reply.setCookie(opts.refreshCookie, rt.token, { httpOnly: true, secure: opts.secureCookies, sameSite: 'strict', path: '/', expires: rt.expiresAt });
    return reply.redirect(appUrl('/'), 303);
  };

  /** Usuario para una cuenta de Google en modo login, o null si no está vinculada ni es vinculable por email. */
  const resolveLogin = async (claims: OidcClaims) => {
    const [identity] = await db
      .select({ id: userIdentities.id, userId: userIdentities.userId })
      .from(userIdentities)
      .where(and(eq(userIdentities.provider, 'google'), eq(userIdentities.subject, claims.sub)));
    if (identity) {
      await db.update(userIdentities).set({ email: claims.email ?? null, lastLoginAt: new Date() }).where(eq(userIdentities.id, identity.id));
      return identity.userId;
    }
    // Google solo es autoritativo para el email de cuentas Gmail y Workspace; en el resto podría no ser del titular.
    const email = claims.email?.toLowerCase();
    const authoritative = claims.email_verified === true && !!email && (email.endsWith('@gmail.com') || !!claims.hd);
    if (!authoritative) return null;
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (!user) return null;
    const linked = await db
      .insert(userIdentities)
      .values({ userId: user.id, provider: 'google', subject: claims.sub, email, lastLoginAt: new Date() })
      .onConflictDoNothing()
      .returning({ id: userIdentities.id });
    // Si el usuario ya tenía otra cuenta de Google vinculada no se sustituye en silencio.
    return linked.length > 0 ? user.id : null;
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
        if (ticket?.kind !== 'link') return fail(reply, 'link', 'expired');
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
      // Lax: la vuelta desde accounts.google.com es una navegación entre sitios y una cookie Strict no llegaría.
      reply.setCookie(FLOW_COOKIE, seal(flow), { httpOnly: true, secure: opts.secureCookies, sameSite: 'lax', path: '/', maxAge: FLOW_TTL_MS / 1000 });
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
      const flow = unseal<Flow>(req.cookies[FLOW_COOKIE]);
      if (!flow) return fail(reply, 'login', 'expired');
      if (req.query.error) return fail(reply, flow.mode, 'cancelled');
      const { code, state } = req.query;
      if (!code || state !== flow.state) return fail(reply, flow.mode, 'expired');

      const replay = replays.get(sha256(code));
      if (replay && replay.exp > Date.now() && replay.state === flow.state) {
        if (flow.mode === 'link') return reply.redirect(appUrl('/ajustes', { google: 'linked' }), 303);
        return replay.userId ? startSession(req, reply, replay.userId) : fail(reply, 'login', 'not_linked');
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
        remember(code, flow.state, flow.userId);
        return reply.redirect(appUrl('/ajustes', { google: 'linked' }), 303);
      }

      const userId = await resolveLogin(claims);
      remember(code, flow.state, userId);
      if (!userId) return fail(reply, 'login', 'not_linked');
      return startSession(req, reply, userId);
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
