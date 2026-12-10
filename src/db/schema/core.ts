import { pgTable, uuid, text, timestamp, integer, pgEnum, uniqueIndex, index } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  email: text().notNull().unique(),
  passwordHash: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** Opaque refresh tokens (only the SHA-256 hash is stored). Rotated on every use; a reused token revokes its family. */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid().notNull(),
    tokenHash: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    usedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('refresh_tokens_hash_idx').on(t.tokenHash), index('refresh_tokens_family_idx').on(t.familyId)],
);

export const passkeys = pgTable('passkeys', {
  id: text().primaryKey(), // credential ID (base64url)
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  publicKey: text().notNull(), // base64url
  counter: integer().notNull().default(0),
  transports: text().array(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const integrationProvider = pgEnum('integration_provider', ['garmin']);

export const integrations = pgTable(
  'integrations',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    provider: integrationProvider().notNull(),
    /** AES-256-GCM encrypted API key: iv.tag.ciphertext (base64url) */
    secretEnc: text().notNull(),
    keyExpiresAt: timestamp({ withTimezone: true }),
    lastSyncAt: timestamp({ withTimezone: true }),
    lastError: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('integrations_user_provider_idx').on(t.userId, t.provider)],
);
