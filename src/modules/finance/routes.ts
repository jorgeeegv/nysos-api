import { z } from 'zod';
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { accounts, budgets, categories, transactions } from '../../db/schema/index.js';

const Currency = z.string().length(3).toUpperCase().default('EUR');
const Month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');
const IsoDate = z.iso.date();

const AccountIn = z.object({
  name: z.string().min(1).max(80),
  kind: z.enum(['checking', 'savings', 'cash', 'broker', 'other']),
  currency: Currency,
  openingBalanceCents: z.number().int().default(0),
});
const Account = AccountIn.extend({ id: z.uuid(), archived: z.boolean() });

const CategoryIn = z.object({
  name: z.string().min(1).max(80),
  nature: z.enum(['need', 'want', 'income', 'saving']),
  fixed: z.boolean().default(false),
  parentId: z.uuid().nullable().default(null),
});
const Category = CategoryIn.extend({ id: z.uuid() });

const TransactionIn = z
  .object({
    kind: z.enum(['income', 'expense', 'transfer']),
    amountCents: z.number().int().positive(),
    currency: Currency,
    occurredOn: IsoDate,
    accountId: z.uuid(),
    toAccountId: z.uuid().nullable().default(null),
    categoryId: z.uuid().nullable().default(null),
    note: z.string().max(500).nullable().default(null),
    tags: z.array(z.string().max(40)).max(20).default([]),
  })
  .refine((t) => (t.kind === 'transfer') === (t.toAccountId !== null), {
    message: 'toAccountId is required for transfers and only for transfers',
  });
const Transaction = z.object({
  id: z.uuid(),
  kind: z.enum(['income', 'expense', 'transfer']),
  amountCents: z.number(),
  currency: z.string(),
  occurredOn: z.string(),
  accountId: z.uuid(),
  toAccountId: z.uuid().nullable(),
  categoryId: z.uuid().nullable(),
  note: z.string().nullable(),
  tags: z.array(z.string()),
});

const MonthlySummary = z.object({
  month: z.string(),
  incomeCents: z.number(),
  expenseCents: z.number(),
  netCents: z.number(),
  savingsRate: z.number().nullable(),
  byCategory: z.array(z.object({ categoryId: z.uuid().nullable(), expenseCents: z.number() })),
});

const Cents = z.number().int().min(0).max(1e12);
const BudgetIn = z
  .object({ monthlyIncomeCents: Cents, spendLimitCents: Cents, savingsTargetCents: Cents })
  .refine((b) => b.spendLimitCents + b.savingsTargetCents <= b.monthlyIncomeCents, {
    message: 'spendLimitCents + savingsTargetCents must not exceed monthlyIncomeCents',
  });
const Budget = z.object({ monthlyIncomeCents: z.number(), spendLimitCents: z.number(), savingsTargetCents: z.number(), updatedAt: z.string() });

function monthRange(month: string) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const start = `${month}-01`;
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return { start, next };
}

export const financeRoutes: FastifyPluginAsyncZod<{ db: Db }> = async (app, { db }) => {
  app.addHook('onRequest', app.authenticate);

  app.get('/accounts', { schema: { tags: ['finance'], response: { 200: z.array(Account) } } }, async (req) =>
    db.select().from(accounts).where(eq(accounts.userId, req.user.sub)),
  );
  app.post('/accounts', { schema: { tags: ['finance'], body: AccountIn, response: { 201: Account } } }, async (req, reply) => {
    const [row] = await db.insert(accounts).values({ ...req.body, userId: req.user.sub }).returning();
    return reply.code(201).send(row!);
  });

  app.get('/categories', { schema: { tags: ['finance'], response: { 200: z.array(Category) } } }, async (req) =>
    db.select().from(categories).where(eq(categories.userId, req.user.sub)),
  );
  app.post('/categories', { schema: { tags: ['finance'], body: CategoryIn, response: { 201: Category } } }, async (req, reply) => {
    const [row] = await db.insert(categories).values({ ...req.body, userId: req.user.sub }).returning();
    return reply.code(201).send(row!);
  });

  /** Presupuesto mensual: null hasta que el usuario lo configura. */
  app.get('/budget', { schema: { tags: ['finance'], response: { 200: Budget.nullable() } } }, async (req) => {
    const [row] = await db.select().from(budgets).where(eq(budgets.userId, req.user.sub));
    return row ? { ...row, updatedAt: row.updatedAt.toISOString() } : null;
  });
  app.put('/budget', { schema: { tags: ['finance'], body: BudgetIn, response: { 200: Budget } } }, async (req) => {
    const values = { ...req.body, updatedAt: new Date() };
    const [row] = await db
      .insert(budgets)
      .values({ ...values, userId: req.user.sub })
      .onConflictDoUpdate({ target: budgets.userId, set: values })
      .returning();
    return { ...row!, updatedAt: row!.updatedAt.toISOString() };
  });

  app.get(
    '/transactions',
    { schema: { tags: ['finance'], querystring: z.object({ month: Month }), response: { 200: z.array(Transaction) } } },
    async (req) => {
      const { start, next } = monthRange(req.query.month);
      return db
        .select()
        .from(transactions)
        .where(and(eq(transactions.userId, req.user.sub), gte(transactions.occurredOn, start), lt(transactions.occurredOn, next)))
        .orderBy(desc(transactions.occurredOn), desc(transactions.createdAt));
    },
  );
  app.post('/transactions', { schema: { tags: ['finance'], body: TransactionIn, response: { 201: Transaction } } }, async (req, reply) => {
    const [row] = await db.insert(transactions).values({ ...req.body, userId: req.user.sub }).returning();
    return reply.code(201).send(row!);
  });
  app.delete('/transactions/:id', { schema: { tags: ['finance'], params: z.object({ id: z.uuid() }) } }, async (req, reply) => {
    await db.delete(transactions).where(and(eq(transactions.id, req.params.id), eq(transactions.userId, req.user.sub)));
    return reply.code(204).send();
  });

  app.get(
    '/summary',
    { schema: { tags: ['finance'], querystring: z.object({ month: Month }), response: { 200: MonthlySummary } } },
    async (req) => {
      const { start, next } = monthRange(req.query.month);
      const scope = and(eq(transactions.userId, req.user.sub), gte(transactions.occurredOn, start), lt(transactions.occurredOn, next));

      const [totals] = await db
        .select({
          income: sql<string>`coalesce(sum(${transactions.amountCents}) filter (where ${transactions.kind} = 'income'), 0)`,
          expense: sql<string>`coalesce(sum(${transactions.amountCents}) filter (where ${transactions.kind} = 'expense'), 0)`,
        })
        .from(transactions)
        .where(scope);

      const byCategory = await db
        .select({ categoryId: transactions.categoryId, expenseCents: sql<string>`sum(${transactions.amountCents})` })
        .from(transactions)
        .where(and(scope, eq(transactions.kind, 'expense')))
        .groupBy(transactions.categoryId)
        .orderBy(desc(sql`sum(${transactions.amountCents})`));

      const incomeCents = Number(totals?.income ?? 0);
      const expenseCents = Number(totals?.expense ?? 0);
      return {
        month: req.query.month,
        incomeCents,
        expenseCents,
        netCents: incomeCents - expenseCents,
        savingsRate: incomeCents > 0 ? (incomeCents - expenseCents) / incomeCents : null,
        byCategory: byCategory.map((r) => ({ categoryId: r.categoryId, expenseCents: Number(r.expenseCents) })),
      };
    },
  );
};
