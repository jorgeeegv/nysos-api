import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { and, asc, eq, ne } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { accessRequests, themePreference, users } from '../../db/schema/index.js';
import type { AuthCookies } from '../auth/cookies.js';
import type { AccessControl } from '../access/service.js';
import { AuthError, changePassword, familyOfToken, listSessions, revokeFamily, revokeOtherFamilies, verifyCredentials } from '../auth/service.js';

const Theme = z.enum(themePreference.enumValues);
const Profile = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string().nullable(),
  theme: Theme,
  createdAt: z.string(),
  /** Administrador (OWNER_EMAIL): ve y decide las solicitudes de acceso. */
  isAdmin: z.boolean(),
  /** false si solo entra con Google (puede poner contraseña sin la actual). */
  hasPassword: z.boolean(),
});
const ProfilePatch = z
  .object({
    displayName: z.string().trim().max(80).nullable().optional(),
    theme: Theme.optional(),
    email: z.email().max(320).optional(),
    /** Obligatoria solo para cambiar el email. */
    currentPassword: z.string().min(1).max(256).optional(),
  })
  .refine((b) => !b.email || b.currentPassword, { message: 'currentPassword is required to change the email', path: ['currentPassword'] });
const Session = z.object({ id: z.uuid(), createdAt: z.string(), lastUsedAt: z.string(), userAgent: z.string().nullable(), current: z.boolean() });
const Err = z.object({ error: z.string() });

const profileColumns = {
  id: users.id,
  email: users.email,
  displayName: users.displayName,
  theme: users.theme,
  createdAt: users.createdAt,
  passwordHash: users.passwordHash,
};

/** Ajustes de la cuenta: perfil, preferencias, contraseña y sesiones abiertas. */
export const accountRoutes: FastifyPluginAsyncZod<{ db: Db; access: AccessControl; cookies: AuthCookies; dataDir?: string }> = async (app, { db, access, cookies, dataDir }) => {
  const toProfile = ({ passwordHash, ...u }: { id: string; email: string; displayName: string | null; theme: z.infer<typeof Theme>; createdAt: Date; passwordHash: string | null }) => ({
    ...u,
    createdAt: u.createdAt.toISOString(),
    isAdmin: access.isOwnerEmail(u.email),
    hasPassword: passwordHash !== null,
  });

  app.addHook('onRequest', app.authenticate);

  app.get('/', { schema: { tags: ['account'], response: { 200: Profile, 401: Err } } }, async (req, reply) => {
    const [user] = await db.select(profileColumns).from(users).where(eq(users.id, req.user.sub));
    if (!user) return reply.code(401).send({ error: 'unauthorized' });
    return toProfile(user);
  });

  app.patch(
    '/',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: { tags: ['account'], body: ProfilePatch, response: { 200: Profile, 401: Err, 403: Err, 409: Err } },
    },
    async (req, reply) => {
      const { displayName, theme, email, currentPassword } = req.body;
      const patch: Partial<typeof users.$inferInsert> = { updatedAt: new Date() };
      if (displayName !== undefined) patch.displayName = displayName || null;
      if (theme) patch.theme = theme;

      if (email) {
        const [me] = await db.select({ email: users.email }).from(users).where(eq(users.id, req.user.sub));
        if (!me) return reply.code(401).send({ error: 'unauthorized' });
        const nextEmail = email.toLowerCase();
        if (nextEmail !== me.email) {
          try {
            await verifyCredentials(db, me.email, currentPassword!);
          } catch (err) {
            if (err instanceof AuthError) return reply.code(403).send({ error: 'invalid_password' });
            throw err;
          }
          const [taken] = await db.select({ id: users.id }).from(users).where(and(eq(users.email, nextEmail), ne(users.id, req.user.sub)));
          if (taken) return reply.code(409).send({ error: 'email_taken' });
          // Nadie puede hacerse administrador cambiándose el email al de OWNER_EMAIL, salvo el primer usuario de la
          // instalación (el dueño cuya cuenta es anterior a configurar OWNER_EMAIL).
          if (access.isOwnerEmail(nextEmail)) {
            const [first] = await db.select({ id: users.id }).from(users).orderBy(asc(users.createdAt)).limit(1);
            if (first?.id !== req.user.sub) return reply.code(409).send({ error: 'email_taken' });
          }
          patch.email = nextEmail;
        }
      }

      const [user] = await db.update(users).set(patch).where(eq(users.id, req.user.sub)).returning(profileColumns);
      if (!user) return reply.code(401).send({ error: 'unauthorized' });
      return toProfile(user);
    },
  );

  /**
   * Borra la cuenta y todos sus datos del servidor (cascada desde users). Confirma con la contraseña o, si solo entra
   * con Google, escribiendo su email. El administrador no puede: dejaría la instalación sin quien apruebe accesos.
   */
  app.delete(
    '/',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['account'],
        body: z.object({ currentPassword: z.string().min(1).max(256).optional(), confirmEmail: z.string().max(320).optional() }),
        response: { 204: z.null(), 401: Err, 403: Err, 409: Err },
      },
    },
    async (req, reply) => {
      const [me] = await db.select(profileColumns).from(users).where(eq(users.id, req.user.sub));
      if (!me) return reply.code(401).send({ error: 'unauthorized' });
      if (access.isOwnerEmail(me.email)) return reply.code(409).send({ error: 'owner_account' });
      if (me.passwordHash !== null) {
        try {
          await verifyCredentials(db, me.email, req.body.currentPassword ?? '');
        } catch (err) {
          if (err instanceof AuthError) return reply.code(403).send({ error: 'invalid_password' });
          throw err;
        }
      } else if (req.body.confirmEmail?.trim().toLowerCase() !== me.email) {
        return reply.code(403).send({ error: 'email_mismatch' });
      }
      // Los ficheros primero: si fallan, la cuenta sigue y se puede reintentar.
      if (dataDir) await rm(join(dataDir, 'garmin', me.id), { recursive: true, force: true });
      await db.transaction(async (tx) => {
        await tx.delete(accessRequests).where(eq(accessRequests.email, me.email));
        await tx.delete(users).where(eq(users.id, me.id));
      });
      cookies.clearRefresh(reply);
      return reply.code(204).send(null);
    },
  );

  app.put(
    '/password',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: {
        tags: ['account'],
        body: z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(12).max(256) }),
        response: { 204: z.null(), 403: Err },
      },
    },
    async (req, reply) => {
      try {
        await changePassword(db, req.user.sub, req.body.currentPassword, req.body.newPassword);
      } catch (err) {
        if (err instanceof AuthError) return reply.code(403).send({ error: 'invalid_password' });
        throw err;
      }
      // El resto de dispositivos tendrán que volver a entrar; este sigue dentro.
      const current = await familyOfToken(db, cookies.readRefresh(req));
      await revokeOtherFamilies(db, req.user.sub, current?.userId === req.user.sub ? current.familyId : null);
      return reply.code(204).send(null);
    },
  );

  app.get('/sessions', { schema: { tags: ['account'], response: { 200: z.array(Session) } } }, async (req) => {
    const current = await familyOfToken(db, cookies.readRefresh(req));
    const rows = await listSessions(db, req.user.sub);
    return rows.map((r) => ({
      id: r.familyId,
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: r.lastUsedAt.toISOString(),
      userAgent: r.userAgent,
      current: r.familyId === current?.familyId,
    }));
  });

  app.delete(
    '/sessions/:id',
    { schema: { tags: ['account'], params: z.object({ id: z.uuid() }), response: { 204: z.null(), 404: Err } } },
    async (req, reply) => {
      const ok = await revokeFamily(db, req.user.sub, req.params.id);
      return ok ? reply.code(204).send(null) : reply.code(404).send({ error: 'not_found' });
    },
  );

  app.post('/sessions/revoke-others', { schema: { tags: ['account'], response: { 204: z.null() } } }, async (req, reply) => {
    const current = await familyOfToken(db, cookies.readRefresh(req));
    await revokeOtherFamilies(db, req.user.sub, current?.userId === req.user.sub ? current.familyId : null);
    return reply.code(204).send(null);
  });
};
