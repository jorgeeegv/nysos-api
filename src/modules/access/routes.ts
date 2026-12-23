import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { accessRequestStatus, users } from '../../db/schema/index.js';
import {
  approveAccessRequest,
  blockAccessRequest,
  blockUser,
  deleteUser,
  listAccessRequests,
  listUsers,
  rejectAccessRequest,
  unblockAccessRequest,
  unblockUser,
  type AccessControl,
} from './service.js';

const Err = z.object({ error: z.string() });
const Status = z.enum(accessRequestStatus.enumValues);
const AccessRequest = z.object({
  id: z.uuid(),
  method: z.enum(['google', 'password']),
  email: z.string(),
  userAgent: z.string().nullable(),
  status: Status,
  attempts: z.number().int(),
  createdAt: z.iso.datetime(),
  lastAttemptAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
});

const Id = z.object({ id: z.uuid() });

const adminHook = (app: FastifyInstance, access: AccessControl) => async (req: FastifyRequest, reply: FastifyReply) => {
  await app.authenticate(req, reply);
  if (reply.sent) return;
  if (!(await access.isAdmin(req.user.sub))) await reply.code(403).send({ error: 'forbidden' });
};

/** Solicitudes de acceso: solo el administrador (usuario con OWNER_EMAIL). */
export const accessRequestRoutes: FastifyPluginAsyncZod<{ db: Db; access: AccessControl }> = async (app, opts) => {
  const { db, access } = opts;
  const adminOnly = adminHook(app as unknown as FastifyInstance, access);
  const decided = (reply: FastifyReply, error: string | null) =>
    error ? reply.code(error === 'not_found' ? 404 : 409).send({ error }) : reply.code(204).send(null);

  app.get(
    '/',
    {
      onRequest: [adminOnly],
      schema: { tags: ['access'], querystring: z.object({ status: z.enum(['pending', 'all']).default('pending') }), response: { 200: z.array(AccessRequest), 401: Err, 403: Err } },
    },
    async (req) => {
      const rows = await listAccessRequests(db, req.query.status === 'all' ? accessRequestStatus.enumValues : ['pending']);
      return rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        lastAttemptAt: r.lastAttemptAt.toISOString(),
        decidedAt: r.decidedAt?.toISOString() ?? null,
      }));
    },
  );

  app.post(
    '/:id/approve',
    { onRequest: [adminOnly], schema: { tags: ['access'], params: Id, response: { 204: z.null(), 401: Err, 403: Err, 404: Err, 409: Err } } },
    async (req, reply) => decided(reply, await approveAccessRequest(db, req.params.id)),
  );

  app.post(
    '/:id/reject',
    { onRequest: [adminOnly], schema: { tags: ['access'], params: Id, response: { 204: z.null(), 401: Err, 403: Err, 404: Err } } },
    async (req, reply) => decided(reply, await rejectAccessRequest(db, req.params.id)),
  );

  for (const [action, run] of [
    ['block', blockAccessRequest],
    ['unblock', unblockAccessRequest],
  ] as const) {
    app.post(
      `/:id/${action}`,
      { onRequest: [adminOnly], schema: { tags: ['access'], params: Id, response: { 204: z.null(), 401: Err, 403: Err, 404: Err } } },
      async (req, reply) => decided(reply, await run(db, req.params.id)),
    );
  }
};

const ManagedUser = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string().nullable(),
  createdAt: z.iso.datetime(),
  blockedAt: z.iso.datetime().nullable(),
  lastSeenAt: z.iso.datetime().nullable(),
});

/** Usuarios con acceso: solo el administrador los ve, bloquea o elimina. Nunca devuelve sus datos, solo la cuenta. */
export const userAdminRoutes: FastifyPluginAsyncZod<{ db: Db; access: AccessControl; dataDir?: string }> = async (app, { db, access, dataDir }) => {
  const adminOnly = adminHook(app as unknown as FastifyInstance, access);
  const response = { 204: z.null(), 401: Err, 403: Err, 404: Err, 409: Err };

  app.get('/', { onRequest: [adminOnly], schema: { tags: ['access'], response: { 200: z.array(ManagedUser), 401: Err, 403: Err } } }, async () => {
    const rows = await listUsers(db, access.ownerEmail!);
    return rows.map((u) => ({
      ...u,
      createdAt: u.createdAt.toISOString(),
      blockedAt: u.blockedAt?.toISOString() ?? null,
      lastSeenAt: u.lastSeenAt?.toISOString() ?? null,
    }));
  });

  /** El administrador no puede bloquearse ni eliminarse: nadie podría deshacerlo. */
  const act = async (id: string, reply: FastifyReply, run: (user: { id: string; email: string }) => Promise<void>) => {
    const [user] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, id));
    if (!user) return reply.code(404).send({ error: 'not_found' });
    if (access.isOwnerEmail(user.email)) return reply.code(409).send({ error: 'owner_account' });
    await run(user);
    return reply.code(204).send(null);
  };

  app.post('/:id/block', { onRequest: [adminOnly], schema: { tags: ['access'], params: Id, response } }, async (req, reply) => act(req.params.id, reply, (u) => blockUser(db, u.id)));
  app.post('/:id/unblock', { onRequest: [adminOnly], schema: { tags: ['access'], params: Id, response } }, async (req, reply) => act(req.params.id, reply, (u) => unblockUser(db, u.id)));
  app.delete('/:id', { onRequest: [adminOnly], schema: { tags: ['access'], params: Id, response } }, async (req, reply) => act(req.params.id, reply, (u) => deleteUser(db, dataDir, u)));
};
