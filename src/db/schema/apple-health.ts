import { date, integer, pgTable, primaryKey, real, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './core.js';

/** Token del Atajo que envía los datos de Apple Salud. Uno por usuario; solo se guarda su SHA-256. */
export const appleHealthTokens = pgTable('apple_health_tokens', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text().notNull().unique(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp({ withTimezone: true }),
});

/** Resumen diario de Apple Salud. Va aparte de daily_health (Garmin): cada fuente se sincroniza y se borra por su lado. */
export const appleHealthDaily = pgTable(
  'apple_health_daily',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    day: date().notNull(),
    steps: integer(),
    /** Sueño de la noche que termina ese día. */
    sleepSeconds: integer(),
    weightKg: real(),
    restingHr: integer(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.day] })],
);
