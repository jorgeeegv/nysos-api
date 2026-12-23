import { pgTable, uuid, text, timestamp, integer, pgEnum, uniqueIndex, index } from 'drizzle-orm/pg-core';

export const themePreference = pgEnum('theme_preference', ['system', 'light', 'dark']);

export const users = pgTable('users', {
  id: uuid().primaryKey().defaultRandom(),
  email: text().notNull().unique(),
  /** null: usuario que solo entra con Google (aprobado desde una solicitud de acceso). */
  passwordHash: text(),
  displayName: text(),
  theme: themePreference().notNull().default('system'),
  /** Bloqueado por el administrador: no puede entrar ni usar sus sesiones o tokens, pero conserva sus datos. */
  blockedAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Opaque refresh tokens (only the SHA-256 hash is stored). Rotated on every use; a reused token revokes its family.
 * A family is one signed-in device ("sesión"); its first row's createdAt is when that device logged in.
 */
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
    /** User-Agent of the device that obtained this token (to name the session in Ajustes). */
    userAgent: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('refresh_tokens_hash_idx').on(t.tokenHash), index('refresh_tokens_family_idx').on(t.familyId), index('refresh_tokens_user_idx').on(t.userId)],
);

export const passkeys = pgTable('passkeys', {
  id: text().primaryKey(), // credential ID (base64url)
  userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
  publicKey: text().notNull(), // base64url
  counter: integer().notNull().default(0),
  transports: text().array(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const identityProvider = pgEnum('identity_provider', ['google']);

/** Cuentas externas (OpenID Connect) vinculadas a un usuario. `subject` es el `sub` estable del proveedor, nunca el email. */
export const userIdentities = pgTable(
  'user_identities',
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid().notNull().references(() => users.id, { onDelete: 'cascade' }),
    provider: identityProvider().notNull(),
    subject: text().notNull(),
    /** Email de la cuenta externa en el último inicio de sesión (solo para mostrarlo en Ajustes). */
    email: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp({ withTimezone: true }),
  },
  (t) => [uniqueIndex('user_identities_provider_subject_idx').on(t.provider, t.subject), uniqueIndex('user_identities_user_provider_idx').on(t.userId, t.provider)],
);

export const accessRequestStatus = pgEnum('access_request_status', ['pending', 'approved', 'rejected', 'blocked']);
export const accessRequestMethod = pgEnum('access_request_method', ['google', 'password']);

/**
 * Intentos de entrar de quien no tiene usuario. Solo el administrador (OWNER_EMAIL) los aprueba desde Ajustes.
 * `key` deduplica: `google:<sub>` o `password:<email>`; repetir el intento solo actualiza la fila.
 */
export const accessRequests = pgTable(
  'access_requests',
  {
    id: uuid().primaryKey().defaultRandom(),
    key: text().notNull(),
    method: accessRequestMethod().notNull(),
    email: text().notNull(),
    /** `sub` de Google (método google). */
    subject: text(),
    /** Contraseña elegida al pedir acceso (método password), ya con argon2id. */
    passwordHash: text(),
    userAgent: text(),
    status: accessRequestStatus().notNull().default('pending'),
    attempts: integer().notNull().default(1),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp({ withTimezone: true }),
  },
  (t) => [uniqueIndex('access_requests_key_idx').on(t.key), index('access_requests_status_idx').on(t.status)],
);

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
    /** A sync holds this lease while it runs (API and worker are separate processes). */
    syncLockedUntil: timestamp({ withTimezone: true }),
    /** After a 429, no sync is attempted before this instant (Retry-After or default cooldown). */
    rateLimitedUntil: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('integrations_user_provider_idx').on(t.userId, t.provider)],
);

/**
 * Reloj de cada usuario. Sin fila se asume Garmin (clave en `integrations`). Xiaomi no tiene API: los datos llegan
 * de Salud de Apple con un Atajo de iOS que se identifica con este token (solo se guarda su SHA-256).
 */
export const watchSettings = pgTable('watch_settings', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  brand: text({ enum: ['garmin', 'xiaomi'] }).notNull().default('garmin'),
  tokenHash: text().unique(),
  tokenCreatedAt: timestamp({ withTimezone: true }),
  /** Última vez que el Atajo envió datos válidos. */
  lastReceivedAt: timestamp({ withTimezone: true }),
});
