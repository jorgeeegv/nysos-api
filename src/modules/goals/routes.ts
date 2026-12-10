import { z } from 'zod';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { goalEntries, goalKind, goals } from '../../db/schema/index.js';

const IsoDate = z.iso.date();
const Value = z.number().finite().min(-1e12).max(1e12);
const Kind = z.enum(goalKind.enumValues);

const GoalIn = z.object({
  kind: Kind,
  title: z.string().trim().min(1).max(80),
  /** 'kg', 'EUR' (valores en céntimos) o texto libre. */
  unit: z.string().trim().min(1).max(12),
  startValue: Value,
  targetValue: Value,
  startDate: IsoDate,
  deadline: IsoDate.nullable().default(null),
});
const GoalPatch = GoalIn.partial().extend({ archived: z.boolean().optional() });
const Entry = z.object({ id: z.uuid(), recordedOn: z.string(), value: z.number() });
const Goal = z.object({
  id: z.uuid(),
  kind: Kind,
  title: z.string(),
  unit: z.string(),
  startValue: z.number(),
  targetValue: z.number(),
  startDate: z.string(),
  deadline: z.string().nullable(),
  archived: z.boolean(),
  createdAt: z.string(),
  entries: z.array(Entry),
});
const EntryIn = z.object({ recordedOn: IsoDate, value: Value });
const IdParam = z.object({ id: z.uuid() });
const Err = z.object({ error: z.string() });

type GoalRow = typeof goals.$inferSelect;
const toGoal = (g: GoalRow, entries: z.infer<typeof Entry>[]) => ({ ...g, createdAt: g.createdAt.toISOString(), entries });

/** Objetivos medibles con su histórico; la estimación de fecha se calcula en el cliente. */
export const goalRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  const owned = async (userId: string, id: string) => {
    const [g] = await db.select().from(goals).where(and(eq(goals.id, id), eq(goals.userId, userId)));
    return g ?? null;
  };
  const entriesOf = (id: string) =>
    db
      .select({ id: goalEntries.id, recordedOn: goalEntries.recordedOn, value: goalEntries.value })
      .from(goalEntries)
      .where(eq(goalEntries.goalId, id))
      .orderBy(asc(goalEntries.recordedOn), asc(goalEntries.createdAt));

  app.get(
    '/',
    { schema: { tags: ['goals'], querystring: z.object({ archived: z.stringbool().default(false) }), response: { 200: z.array(Goal) } } },
    async (req) => {
      const rows = await db
        .select()
        .from(goals)
        .where(and(eq(goals.userId, req.user.sub), eq(goals.archived, req.query.archived)))
        .orderBy(asc(goals.createdAt));
      if (rows.length === 0) return [];
      const entries = await db
        .select({ id: goalEntries.id, goalId: goalEntries.goalId, recordedOn: goalEntries.recordedOn, value: goalEntries.value })
        .from(goalEntries)
        .where(inArray(goalEntries.goalId, rows.map((g) => g.id)))
        .orderBy(asc(goalEntries.recordedOn), asc(goalEntries.createdAt));
      return rows.map((g) => toGoal(g, entries.filter((e) => e.goalId === g.id).map((e) => ({ id: e.id, recordedOn: e.recordedOn, value: e.value }))));
    },
  );

  app.post('/', { schema: { tags: ['goals'], body: GoalIn, response: { 201: Goal } } }, async (req, reply) => {
    const [row] = await db.insert(goals).values({ ...req.body, userId: req.user.sub }).returning();
    return reply.code(201).send(toGoal(row!, []));
  });

  app.patch('/:id', { schema: { tags: ['goals'], params: IdParam, body: GoalPatch, response: { 200: Goal, 404: Err } } }, async (req, reply) => {
    if (!(await owned(req.user.sub, req.params.id))) return reply.code(404).send({ error: 'not_found' });
    const [row] = await db.update(goals).set(req.body).where(eq(goals.id, req.params.id)).returning();
    return toGoal(row!, await entriesOf(row!.id));
  });

  app.delete('/:id', { schema: { tags: ['goals'], params: IdParam } }, async (req, reply) => {
    await db.delete(goals).where(and(eq(goals.id, req.params.id), eq(goals.userId, req.user.sub)));
    return reply.code(204).send();
  });

  app.post(
    '/:id/entries',
    { schema: { tags: ['goals'], params: IdParam, body: EntryIn, response: { 201: Entry, 404: Err } } },
    async (req, reply) => {
      if (!(await owned(req.user.sub, req.params.id))) return reply.code(404).send({ error: 'not_found' });
      const [row] = await db
        .insert(goalEntries)
        .values({ goalId: req.params.id, ...req.body })
        .returning({ id: goalEntries.id, recordedOn: goalEntries.recordedOn, value: goalEntries.value });
      return reply.code(201).send(row!);
    },
  );

  app.delete('/:id/entries/:entryId', { schema: { tags: ['goals'], params: IdParam.extend({ entryId: z.uuid() }) } }, async (req, reply) => {
    if (await owned(req.user.sub, req.params.id))
      await db.delete(goalEntries).where(and(eq(goalEntries.id, req.params.entryId), eq(goalEntries.goalId, req.params.id)));
    return reply.code(204).send();
  });
};
