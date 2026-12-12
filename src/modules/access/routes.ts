import { z } from 'zod';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../../db/client.js';
import { approveAccessRequest, listAccessRequests, rejectAccessRequest, type AccessControl } from './service.js';

const Err = z.object({ error: z.string() });
const Status = z.enum(['pending', 'approved', 'rejected']);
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

/** Solicitudes de acceso: solo el administrador (usuario con OWNER_EMAIL). */
export const accessRequestRoutes: FastifyPluginAsyncZod<{ db: Db; access: AccessControl }> = async (app, opts) => {
  const { db, access } = opts;
  const adminOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    await app.authenticate(req, reply);
    if (reply.sent) return;
    if (!(await access.isAdmin(req.user.sub))) await reply.code(403).send({ error: 'forbidden' });
  };
  const Id = z.object({ id: z.uuid() });
  const decided = (reply: FastifyReply, error: string | null) =>
    error ? reply.code(error === 'not_found' ? 404 : 409).send({ error }) : reply.code(204).send(null);

  app.get(
    '/',
    {
      onRequest: [adminOnly],
      schema: { tags: ['access'], querystring: z.object({ status: z.enum(['pending', 'all']).default('pending') }), response: { 200: z.array(AccessRequest), 401: Err, 403: Err } },
    },
    async (req) => {
      const rows = await listAccessRequests(db, req.query.status === 'all' ? ['pending', 'approved', 'rejected'] : ['pending']);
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
};
