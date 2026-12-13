import { pgTable, uuid, text, timestamp, date, boolean, integer, uniqueIndex, index } from 'drizzle-orm/pg-core';
import { users } from './core.js';

/** Web Push subscriptions (one per installed PWA / browser). The endpoint is unique per device. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    endpoint: text().notNull(),
    p256dh: text().notNull(),
    auth: text().notNull(),
    userAgent: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastSuccessAt: timestamp({ withTimezone: true }),
    /** Último intento de envío y su resultado (HTTP del servicio push y motivo, p. ej. BadJwtToken de Apple). */
    lastAttemptAt: timestamp({ withTimezone: true }),
    lastStatus: integer(),
    lastError: text(),
  },
  (t) => [uniqueIndex('push_subscriptions_endpoint_idx').on(t.endpoint), index('push_subscriptions_user_idx').on(t.userId)],
);

/**
 * Daily reminder for a supplement. Supplements live on the device (IndexedDB); the PWA mirrors here only
 * what the server needs to send the notification: id, label and local time.
 */
export const supplementReminders = pgTable(
  'supplement_reminders',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    /** Id of the supplement in the PWA's local store. */
    supplementId: text().notNull(),
    name: text().notNull(),
    emoji: text().notNull().default('💊'),
    dose: text().notNull().default(''),
    /** Local time "HH:MM" in `timeZone`. */
    time: text().notNull(),
    timeZone: text().notNull(),
    enabled: boolean().notNull().default(true),
    /** Local day the reminder was last sent (one notification per day at most). */
    lastSentOn: date(),
    /** Local day it was marked as taken: if it is today, the reminder is not sent. */
    takenOn: date(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('supplement_reminders_user_supp_idx').on(t.userId, t.supplementId)],
);

/** Última pasada de cada job del worker (para diagnosticar desde la PWA si el worker está vivo). */
export const workerHeartbeats = pgTable('worker_heartbeats', {
  job: text().primaryKey(),
  lastRunAt: timestamp({ withTimezone: true }).notNull(),
});
