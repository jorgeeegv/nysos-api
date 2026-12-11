import { pgTable, uuid, text, timestamp, bigint, char, date, pgEnum, index, numeric, boolean, smallint, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { users } from './core.js';

export const accountKind = pgEnum('account_kind', ['checking', 'savings', 'cash', 'broker', 'other']);
export const categoryNature = pgEnum('category_nature', ['need', 'want', 'income', 'saving']);
export const txKind = pgEnum('tx_kind', ['income', 'expense', 'transfer']);
/** pending: entró sola (Atajo de iOS) y falta revisarla; confirmed: revisada o creada a mano. */
export const txStatus = pgEnum('tx_status', ['confirmed', 'pending']);
export const txSource = pgEnum('tx_source', ['manual', 'shortcut']);
export const investmentKind = pgEnum('investment_kind', ['index_fund', 'etf', 'stock', 'crypto', 'deposit', 'pension', 'other']);
export const flowKind = pgEnum('flow_kind', ['contribution', 'withdrawal']);

/** Money is always stored as integer cents (bigint) with an explicit ISO 4217 currency. */
const cents = (name?: string) => (name ? bigint(name, { mode: 'number' }) : bigint({ mode: 'number' }));

export const accounts = pgTable('accounts', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text().notNull(),
  kind: accountKind().notNull(),
  currency: char({ length: 3 }).notNull().default('EUR'),
  openingBalanceCents: cents().notNull().default(0),
  archived: boolean().notNull().default(false),
});

export const categories = pgTable('categories', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  parentId: uuid().references((): AnyPgColumn => categories.id, { onDelete: 'set null' }),
  name: text().notNull(),
  nature: categoryNature().notNull(),
  fixed: boolean().notNull().default(false),
});

export const recurringTemplates = pgTable('recurring_templates', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  kind: txKind().notNull(),
  amountCents: cents().notNull(),
  currency: char({ length: 3 }).notNull().default('EUR'),
  accountId: uuid().notNull().references(() => accounts.id),
  categoryId: uuid().references(() => categories.id),
  /** RFC 5545 RRULE, e.g. FREQ=MONTHLY;BYMONTHDAY=1 */
  rrule: text().notNull(),
  note: text(),
  active: boolean().notNull().default(true),
});

export const transactions = pgTable(
  'transactions',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    kind: txKind().notNull(),
    /** Always positive; the sign comes from `kind`. */
    amountCents: cents().notNull(),
    currency: char({ length: 3 }).notNull().default('EUR'),
    occurredOn: date().notNull(),
    accountId: uuid().notNull().references(() => accounts.id),
    /** Destination account for transfers. */
    toAccountId: uuid().references(() => accounts.id),
    categoryId: uuid().references(() => categories.id),
    recurringId: uuid().references(() => recurringTemplates.id, { onDelete: 'set null' }),
    note: text(),
    tags: text().array().notNull().default([]),
    status: txStatus().notNull().default('confirmed'),
    source: txSource().notNull().default('manual'),
    /** Comercio tal y como llega del Atajo (Cartera o notificación del banco). */
    merchant: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('transactions_user_date_idx').on(t.userId, t.occurredOn)],
);

/**
 * Token del webhook de ingesta (Atajos de iOS). Se guarda solo su SHA-256; el valor se muestra una vez al crearlo.
 * Un token por usuario: rotarlo invalida el anterior.
 */
export const financeIngestTokens = pgTable('finance_ingest_tokens', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text().notNull().unique(),
  /** Cuenta a la que van los movimientos si el Atajo no indica otra. */
  defaultAccountId: uuid().references(() => accounts.id, { onDelete: 'set null' }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp({ withTimezone: true }),
});

/** Preferencias de avisos push de finanzas y estado del aviso de presupuesto (para no repetirlo en el mes). */
export const financeNotifySettings = pgTable('finance_notify_settings', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  newTransactions: boolean().notNull().default(true),
  budget: boolean().notNull().default(true),
  /** Mes (YYYY-MM) y nivel ya avisados: 1 = 80 % del tope, 2 = tope superado. */
  budgetAlertMonth: text(),
  budgetAlertLevel: smallint().notNull().default(0),
});

export const investments = pgTable('investments', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text().notNull(),
  kind: investmentKind().notNull(),
  isin: text(),
  currency: char({ length: 3 }).notNull().default('EUR'),
  archived: boolean().notNull().default(false),
});

export const investmentFlows = pgTable(
  'investment_flows',
  {
    id: uuid().primaryKey().defaultRandom(),
    investmentId: uuid().notNull().references(() => investments.id, { onDelete: 'cascade' }),
    kind: flowKind().notNull(),
    amountCents: cents().notNull(),
    occurredOn: date().notNull(),
    note: text(),
  },
  (t) => [index('investment_flows_inv_date_idx').on(t.investmentId, t.occurredOn)],
);

export const investmentValuations = pgTable(
  'investment_valuations',
  {
    id: uuid().primaryKey().defaultRandom(),
    investmentId: uuid().notNull().references(() => investments.id, { onDelete: 'cascade' }),
    valueCents: cents().notNull(),
    valuedOn: date().notNull(),
  },
  (t) => [index('investment_valuations_inv_date_idx').on(t.investmentId, t.valuedOn)],
);

export const allocationScenarios = pgTable('allocation_scenarios', {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  name: text().notNull(),
  spendPct: numeric({ precision: 5, scale: 2 }).notNull(),
  savePct: numeric({ precision: 5, scale: 2 }).notNull(),
  investPct: numeric({ precision: 5, scale: 2 }).notNull(),
  expectedReturnPct: numeric({ precision: 5, scale: 2 }).notNull(),
  inflationPct: numeric({ precision: 5, scale: 2 }).notNull(),
  salaryGrowthPct: numeric({ precision: 5, scale: 2 }).notNull().default('0'),
  horizonYears: bigint({ mode: 'number' }).notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
