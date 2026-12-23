import fp from 'fastify-plugin';
import fastifyJwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../../db/client.js';
import { isActiveUser } from './service.js';

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string };
    user: { sub: string };
  }
}

export const ACCESS_TOKEN_TTL = '15m';

export const authPlugin = fp<{ secret: string; db: Db }>(async (app, opts) => {
  await app.register(fastifyJwt, { secret: opts.secret, sign: { expiresIn: ACCESS_TOKEN_TTL } });

  app.decorate('authenticate', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      await req.jwtVerify();
    } catch {
      await reply.code(401).send({ error: 'unauthorized' });
      return;
    }
    // El token vive 15 min: sin esto, un usuario bloqueado o eliminado seguiría dentro hasta que caducara.
    if (!(await isActiveUser(opts.db, req.user.sub))) await reply.code(401).send({ error: 'unauthorized' });
  });
});
