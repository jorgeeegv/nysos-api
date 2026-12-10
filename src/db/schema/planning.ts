import { pgTable, uuid, text, timestamp, bigint, date, pgEnum, index, doublePrecision, boolean } from 'drizzle-orm/pg-core';
import { users } from './core.js';

/**
 * Presupuesto mensual del usuario (una fila por usuario). Importes en céntimos.
 * Es la referencia contra la que la pestaña Finanzas compara el mes en curso.
 */
export const budgets = pgTable('budgets', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** Ingresos netos esperados al mes. */
  monthlyIncomeCents: bigint({ mode: 'number' }).notNull(),
  /** Tope de gasto mensual. */
  spendLimitCents: bigint({ mode: 'number' }).notNull(),
  /** Ahorro objetivo al mes (alimenta la estimación de los objetivos de ahorro). */
  savingsTargetCents: bigint({ mode: 'number' }).notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const goalKind = pgEnum('goal_kind', ['weight', 'savings', 'debt', 'custom']);

/**
 * Objetivo medible (peso, ahorro, deuda u otro). Los valores van en la unidad del objetivo:
 * kg para peso, céntimos para dinero (unit = 'EUR') y libre para el resto.
 */
export const goals = pgTable(
  'goals',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: goalKind().notNull(),
    title: text().notNull(),
    unit: text().notNull(),
    startValue: doublePrecision().notNull(),
    targetValue: doublePrecision().notNull(),
    startDate: date().notNull(),
    deadline: date(),
    archived: boolean().notNull().default(false),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('goals_user_idx').on(t.userId)],
);

/** Mediciones de progreso de un objetivo (peso del día, saldo ahorrado…). */
export const goalEntries = pgTable(
  'goal_entries',
  {
    id: uuid().primaryKey().defaultRandom(),
    goalId: uuid()
      .notNull()
      .references(() => goals.id, { onDelete: 'cascade' }),
    recordedOn: date().notNull(),
    value: doublePrecision().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('goal_entries_goal_date_idx').on(t.goalId, t.recordedOn)],
);
