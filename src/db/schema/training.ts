import { pgTable, uuid, text, timestamp, integer, real, date, jsonb, uniqueIndex, index, bigserial, doublePrecision } from 'drizzle-orm/pg-core';
import { users } from './core.js';

export const activities = pgTable(
  'activities',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    source: text().notNull().default('garmin'),
    externalId: text().notNull(),
    type: text().notNull(),
    name: text(),
    startedAt: timestamp({ withTimezone: true }).notNull(),
    durationS: integer().notNull(),
    distanceM: real(),
    avgHr: integer(),
    maxHr: integer(),
    elevationGainM: real(),
    calories: integer(),
    fitPath: text(),
    raw: jsonb().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('activities_source_external_idx').on(t.userId, t.source, t.externalId),
    index('activities_user_started_idx').on(t.userId, t.startedAt),
  ],
);

export const activitySamples = pgTable(
  'activity_samples',
  {
    id: bigserial({ mode: 'number' }).primaryKey(),
    activityId: uuid().notNull().references(() => activities.id, { onDelete: 'cascade' }),
    t: timestamp({ withTimezone: true }).notNull(),
    hr: integer(),
    speedMs: real(),
    powerW: integer(),
    cadence: integer(),
    lat: doublePrecision(),
    lon: doublePrecision(),
    altitudeM: real(),
  },
  (t) => [index('activity_samples_activity_t_idx').on(t.activityId, t.t)],
);

export const dailyHealth = pgTable(
  'daily_health',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    day: date().notNull(),
    steps: integer(),
    restingHr: integer(),
    sleepSeconds: integer(),
    sleepScore: integer(),
    hrvLastNightAvg: integer(),
    caloriesTotal: integer(),
    intensityMinutes: integer(),
    stressAvg: integer(),
    bodyBatteryHigh: integer(),
    bodyBatteryLow: integer(),
    respirationAvg: real(),
    spo2Avg: real(),
    raw: jsonb().notNull(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('daily_health_user_day_idx').on(t.userId, t.day)],
);

export const bodyMetrics = pgTable(
  'body_metrics',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    measuredAt: timestamp({ withTimezone: true }).notNull(),
    weightKg: real(),
    bodyFatPct: real(),
    systolic: integer(),
    diastolic: integer(),
    source: text().notNull().default('manual'),
  },
  (t) => [index('body_metrics_user_measured_idx').on(t.userId, t.measuredAt)],
);
