import { and, eq } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { integrations, users } from '../../../db/schema/index.js';
import { decryptSecret, encryptSecret } from '../../../lib/crypto.js';

export interface EnvGarminKey {
  apiKey: string;
  /** YYYY-MM-DD, informative: Garmin rejects the key after this date. */
  expiresOn?: string;
  /** Login/email of the owner. Optional when the instance has a single user. */
  user?: string;
}

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };

/** Reads the optional Garmin key managed in Doppler. */
export function envGarminKey(env: { GARMIN_API_KEY?: string; GARMIN_KEY_EXPIRES_ON?: string; GARMIN_USER?: string }): EnvGarminKey | null {
  if (!env.GARMIN_API_KEY) return null;
  return { apiKey: env.GARMIN_API_KEY, expiresOn: env.GARMIN_KEY_EXPIRES_ON, user: env.GARMIN_USER };
}

async function resolveUserId(db: Db, login?: string): Promise<string | null> {
  if (login) {
    const [u] = await db.select({ id: users.id }).from(users).where(eq(users.email, login.toLowerCase()));
    return u?.id ?? null;
  }
  const all = await db.select({ id: users.id }).from(users).limit(2);
  return all.length === 1 ? all[0]!.id : null;
}

/**
 * Makes sure the Garmin integration of the owner uses the key from Doppler.
 * Idempotent: only writes when the key or its expiry changed. The key is stored encrypted (AES-256-GCM)
 * like keys entered from the PWA, so the sync path is the same for both.
 */
export async function applyEnvGarminKey(db: Db, encryptionKey: string, key: EnvGarminKey | null, log: Log): Promise<'none' | 'unchanged' | 'updated' | 'no_user'> {
  if (!key) return 'none';
  const userId = await resolveUserId(db, key.user);
  if (!userId) {
    log.warn({ user: key.user ?? null }, 'GARMIN_API_KEY is set but its user was not found (set GARMIN_USER or create the user)');
    return 'no_user';
  }
  const keyExpiresAt = key.expiresOn ? new Date(`${key.expiresOn}T00:00:00Z`) : null;
  const [row] = await db
    .select()
    .from(integrations)
    .where(and(eq(integrations.userId, userId), eq(integrations.provider, 'garmin')));

  let same = false;
  if (row) {
    try {
      same = decryptSecret(row.secretEnc, encryptionKey) === key.apiKey && (row.keyExpiresAt?.getTime() ?? null) === (keyExpiresAt?.getTime() ?? null);
    } catch {
      same = false; // ENCRYPTION_KEY rotated: rewrite with the current one
    }
  }
  if (same) return 'unchanged';

  const values = { secretEnc: encryptSecret(key.apiKey, encryptionKey), keyExpiresAt, lastError: null };
  await db
    .insert(integrations)
    .values({ userId, provider: 'garmin', ...values })
    .onConflictDoUpdate({ target: [integrations.userId, integrations.provider], set: values });
  log.info({ userId }, 'Garmin key from Doppler applied');
  return 'updated';
}
