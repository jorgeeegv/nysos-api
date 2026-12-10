import { and, eq, isNull } from 'drizzle-orm';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.js';
import { refreshTokens, users } from '../../db/schema/index.js';
import { randomToken, sha256 } from '../../lib/crypto.js';

export const REFRESH_TTL_DAYS = 30;

export class AuthError extends Error {}

export async function hashPassword(password: string) {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyCredentials(db: Db, email: string, password: string) {
  const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
  // Always run a verification to keep timing similar when the user does not exist.
  const hash = user?.passwordHash ?? '$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHRzb21lc2FsdA$J4moa2MM0/6uf3HbY2Tf5Fux8JIBTwIhmhxGRbsY14o';
  const ok = await argon2.verify(hash, password).catch(() => false);
  if (!user || !ok) throw new AuthError('invalid_credentials');
  return user;
}

export async function issueRefreshToken(db: Db, userId: string, familyId: string = randomUUID()) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);
  await db.insert(refreshTokens).values({ userId, familyId, tokenHash: sha256(token), expiresAt });
  return { token, expiresAt };
}

/** Rotates a refresh token. Reusing an already-used token revokes the whole family (theft detection). */
export async function rotateRefreshToken(db: Db, token: string) {
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, sha256(token))).for('update');
    if (!row || row.revokedAt || row.expiresAt < new Date()) return { kind: 'invalid' as const };
    if (row.usedAt) return { kind: 'reused' as const, familyId: row.familyId };

    await tx.update(refreshTokens).set({ usedAt: new Date() }).where(eq(refreshTokens.id, row.id));
    const next = await issueRefreshToken(tx as unknown as Db, row.userId, row.familyId);
    return { kind: 'ok' as const, userId: row.userId, ...next };
  });

  if (result.kind === 'reused') {
    // Committed outside the transaction so the revocation is not rolled back.
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshTokens.familyId, result.familyId), isNull(refreshTokens.revokedAt)));
    throw new AuthError('refresh_reused');
  }
  if (result.kind === 'invalid') throw new AuthError('invalid_refresh');
  return result;
}

export async function revokeFamilyByToken(db: Db, token: string) {
  const [row] = await db.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, sha256(token)));
  if (row) await db.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.familyId, row.familyId));
}
