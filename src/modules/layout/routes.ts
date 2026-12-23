import { z } from 'zod';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { userLayouts } from '../../db/schema/index.js';
import { LayoutSchema, normalizeLayout } from './catalog.js';

/** Secciones del usuario. null: usuario nuevo, la app le enseña el primer uso. */
export const layoutRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/', { schema: { tags: ['account'], response: { 200: LayoutSchema.nullable() } } }, async (req) => {
    const [row] = await db.select({ layout: userLayouts.layout }).from(userLayouts).where(eq(userLayouts.userId, req.user.sub));
    return row ? normalizeLayout(row.layout) : null;
  });

  app.put('/', { schema: { tags: ['account'], body: LayoutSchema, response: { 200: LayoutSchema, 422: z.object({ error: z.string() }) } } }, async (req, reply) => {
    const layout = normalizeLayout(req.body);
    if (!layout) return reply.code(422).send({ error: 'no_active_section' });
    const values = { layout, updatedAt: new Date() };
    await db.insert(userLayouts).values({ userId: req.user.sub, ...values }).onConflictDoUpdate({ target: userLayouts.userId, set: values });
    return layout;
  });
};
