import { z } from 'zod';
import { and, desc, eq, gte, lt, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { accounts, budgets, categories, financeIngestTokens, financeNotifySettings, transactions } from '../../db/schema/index.js';
import { hashToken } from '../../lib/tokens.js';
import { newIngestToken } from './ingest.js';
import { afterTransactionInBackground, getNotifySettings, type Notifier } from './notify.js';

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
  status: z.enum(['confirmed', 'pending']),
  source: z.enum(['manual', 'shortcut']),
  merchant: z.string().nullable(),
});

/** Revisión de un movimiento (sobre todo los que entran solos): todos los campos son opcionales. */
const TransactionPatch = z.object({
  kind: z.enum(['income', 'expense']).optional(),
  amountCents: z.number().int().positive().optional(),
  occurredOn: IsoDate.optional(),
  accountId: z.uuid().optional(),
  categoryId: z.uuid().nullable().optional(),
  note: z.string().max(500).nullable().optional(),
  merchant: z.string().max(120).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  status: z.enum(['confirmed', 'pending']).optional(),
});

const NotifySettings = z.object({ newTransactions: z.boolean(), budget: z.boolean() });
const IngestTokenInfo = z.object({ configured: z.boolean(), defaultAccountId: z.uuid().nullable(), createdAt: z.string().nullable(), lastUsedAt: z.string().nullable() });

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

export const financeRoutes: FastifyPluginAsyncZod<{ db: Db; notifier: Notifier }> = async (app, { db, notifier }) => {
  app.addHook('onRequest', app.authenticate);

  // Cuentas y categorías tienen que ser del usuario: las FK solo garantizan que existen.
  const ownsAccount = async (userId: string, id: string) =>
    (await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.id, id), eq(accounts.userId, userId)))).length > 0;
  const ownsCategory = async (userId: string, id: string) =>
    (await db.select({ id: categories.id }).from(categories).where(and(eq(categories.id, id), eq(categories.userId, userId)))).length > 0;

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
  app.post('/categories', { schema: { tags: ['finance'], body: CategoryIn, response: { 201: Category, 404: z.object({ error: z.string() }) } } }, async (req, reply) => {
    if (req.body.parentId && !(await ownsCategory(req.user.sub, req.body.parentId))) return reply.code(404).send({ error: 'Categoría no encontrada.' });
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
  app.post('/transactions', { schema: { tags: ['finance'], body: TransactionIn, response: { 201: Transaction, 404: z.object({ error: z.string() }) } } }, async (req, reply) => {
    const userId = req.user.sub;
    const { accountId, toAccountId, categoryId } = req.body;
    if (!(await ownsAccount(userId, accountId)) || (toAccountId && !(await ownsAccount(userId, toAccountId)))) return reply.code(404).send({ error: 'Cuenta no encontrada.' });
    if (categoryId && !(await ownsCategory(userId, categoryId))) return reply.code(404).send({ error: 'Categoría no encontrada.' });
    const [row] = await db.insert(transactions).values({ ...req.body, userId: req.user.sub }).returning();
    // Creado a mano: sin aviso de «nuevo movimiento», pero sí cuenta para el aviso de presupuesto.
    afterTransactionInBackground(notifier, row!, { announce: false });
    return reply.code(201).send(row!);
  });

  /** Movimientos que entraron solos y faltan por revisar, de cualquier mes. */
  app.get('/transactions/pending', { schema: { tags: ['finance'], response: { 200: z.array(Transaction) } } }, async (req) =>
    db
      .select()
      .from(transactions)
      .where(and(eq(transactions.userId, req.user.sub), eq(transactions.status, 'pending')))
      .orderBy(desc(transactions.occurredOn), desc(transactions.createdAt)),
  );

  app.patch(
    '/transactions/:id',
    { schema: { tags: ['finance'], params: z.object({ id: z.uuid() }), body: TransactionPatch, response: { 200: Transaction, 404: z.object({ error: z.string() }), 422: z.object({ error: z.string() }) } } },
    async (req, reply) => {
      const userId = req.user.sub;
      const { accountId, categoryId } = req.body;
      const where = and(eq(transactions.id, req.params.id), eq(transactions.userId, userId));
      const [current] = await db.select().from(transactions).where(where);
      if (!current) return reply.code(404).send({ error: 'Movimiento no encontrado.' });
      if (current.kind === 'transfer' && req.body.kind) return reply.code(422).send({ error: 'Una transferencia no puede pasar a gasto o ingreso.' });
      if (accountId && !(await ownsAccount(userId, accountId))) return reply.code(404).send({ error: 'Cuenta no encontrada.' });
      if (categoryId && !(await ownsCategory(userId, categoryId))) return reply.code(404).send({ error: 'Categoría no encontrada.' });
      const set = Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== undefined));
      const [row] = Object.keys(set).length ? await db.update(transactions).set(set).where(where).returning() : [current];
      if (!row) return reply.code(404).send({ error: 'Movimiento no encontrado.' });
      if (req.body.amountCents !== undefined || req.body.kind !== undefined || req.body.occurredOn !== undefined) {
        afterTransactionInBackground(notifier, row, { announce: false });
      }
      return row;
    },
  );
  app.delete('/transactions/:id', { schema: { tags: ['finance'], params: z.object({ id: z.uuid() }) } }, async (req, reply) => {
    await db.delete(transactions).where(and(eq(transactions.id, req.params.id), eq(transactions.userId, req.user.sub)));
    return reply.code(204).send();
  });

  /** Preferencias de avisos push de finanzas. */
  app.get('/notifications', { schema: { tags: ['finance'], response: { 200: NotifySettings } } }, async (req) => {
    const s = await getNotifySettings(db, req.user.sub);
    return { newTransactions: s.newTransactions, budget: s.budget };
  });
  app.put('/notifications', { schema: { tags: ['finance'], body: NotifySettings, response: { 200: NotifySettings } } }, async (req) => {
    await db.insert(financeNotifySettings).values({ userId: req.user.sub, ...req.body }).onConflictDoUpdate({ target: financeNotifySettings.userId, set: req.body });
    return req.body;
  });

  /** Token del webhook para Atajos de iOS. */
  const tokenInfo = async (userId: string) => {
    const [t] = await db.select().from(financeIngestTokens).where(eq(financeIngestTokens.userId, userId));
    return {
      configured: !!t,
      defaultAccountId: t?.defaultAccountId ?? null,
      createdAt: t?.createdAt.toISOString() ?? null,
      lastUsedAt: t?.lastUsedAt?.toISOString() ?? null,
    };
  };
  app.get('/ingest-token', { schema: { tags: ['finance'], response: { 200: IngestTokenInfo } } }, async (req) => tokenInfo(req.user.sub));
  /** Crea o rota el token (el anterior deja de valer). El valor solo se devuelve aquí, una vez. */
  app.post(
    '/ingest-token',
    {
      config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
      schema: { tags: ['finance'], body: z.object({ defaultAccountId: z.uuid().nullable().default(null) }), response: { 200: IngestTokenInfo.extend({ token: z.string() }), 404: z.object({ error: z.string() }) } },
    },
    async (req, reply) => {
      const userId = req.user.sub;
      const { defaultAccountId } = req.body;
      if (defaultAccountId) {
        const [a] = await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.id, defaultAccountId), eq(accounts.userId, userId)));
        if (!a) return reply.code(404).send({ error: 'Cuenta no encontrada.' });
      }
      const token = newIngestToken();
      const values = { tokenHash: hashToken(token), defaultAccountId, createdAt: new Date(), lastUsedAt: null };
      await db.insert(financeIngestTokens).values({ userId, ...values }).onConflictDoUpdate({ target: financeIngestTokens.userId, set: values });
      return { token, ...(await tokenInfo(userId)) };
    },
  );
  /** Cambia la cuenta por defecto sin rotar el token. */
  app.patch(
    '/ingest-token',
    { schema: { tags: ['finance'], body: z.object({ defaultAccountId: z.uuid().nullable() }), response: { 200: IngestTokenInfo, 404: z.object({ error: z.string() }) } } },
    async (req, reply) => {
      const userId = req.user.sub;
      const { defaultAccountId } = req.body;
      if (defaultAccountId) {
        const [a] = await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.id, defaultAccountId), eq(accounts.userId, userId)));
        if (!a) return reply.code(404).send({ error: 'Cuenta no encontrada.' });
      }
      const [t] = await db.update(financeIngestTokens).set({ defaultAccountId }).where(eq(financeIngestTokens.userId, userId)).returning();
      if (!t) return reply.code(404).send({ error: 'Primero crea el token.' });
      return tokenInfo(userId);
    },
  );
  app.delete('/ingest-token', { schema: { tags: ['finance'] } }, async (req, reply) => {
    await db.delete(financeIngestTokens).where(eq(financeIngestTokens.userId, req.user.sub));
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
