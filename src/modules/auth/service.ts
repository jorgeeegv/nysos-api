import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/client.js';
import { refreshTokens, users } from '../../db/schema/index.js';
import { randomToken, sha256 } from '../../lib/crypto.js';

/**
 * Sesión persistente: el refresh token caduca a los 400 días, pero cada uso emite uno nuevo con 400 días más
 * (caducidad deslizante, sin límite absoluto). En la práctica la sesión no caduca mientras se abra la app
 * al menos una vez cada 400 días. 400 es el máximo que admiten los navegadores para una cookie (RFC 6265bis).
 * Solo termina al cerrar sesión, al cambiar la contraseña (resto de dispositivos) o si se detecta robo.
 */
export const REFRESH_TTL_DAYS = 400;
/**
 * Margen para reutilizar un refresh token recién rotado sin tratarlo como robo: dos pestañas que refrescan
 * a la vez o una respuesta perdida por mala cobertura no deben cerrar la sesión.
 */
export const REUSE_GRACE_MS = 30_000;

export class AuthError extends Error {}

/** Existe y el administrador no lo ha bloqueado. Lo comprueba toda petición autenticada, con sesión o con token de Atajos. */
export async function isActiveUser(db: Db, userId: string) {
  const [user] = await db.select({ blockedAt: users.blockedAt }).from(users).where(eq(users.id, userId));
  return !!user && !user.blockedAt;
}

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

export async function issueRefreshToken(db: Db, userId: string, opts: { familyId?: string; userAgent?: string | null } = {}) {
  const token = randomToken();
  const familyId = opts.familyId ?? randomUUID();
  const expiresAt = new Date(Date.now() + REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000);
  await db.insert(refreshTokens).values({ userId, familyId, tokenHash: sha256(token), expiresAt, userAgent: opts.userAgent?.slice(0, 512) ?? null });
  return { token, expiresAt, familyId };
}

/** Rotates a refresh token. Reusing an already-used token revokes the whole family (theft detection). */
export async function rotateRefreshToken(db: Db, token: string, userAgent?: string | null, now: Date = new Date()) {
  const result = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, sha256(token))).for('update');
    // Antes que el resto: el dispositivo demuestra que era suyo, así que se le puede decir por qué ya no entra.
    if (row && !(await isActiveUser(tx as unknown as Db, row.userId))) return { kind: 'blocked' as const };
    if (!row || row.revokedAt || row.expiresAt < now) return { kind: 'invalid' as const };
    if (row.usedAt && now.getTime() - row.usedAt.getTime() > REUSE_GRACE_MS) return { kind: 'reused' as const, familyId: row.familyId };

    if (!row.usedAt) await tx.update(refreshTokens).set({ usedAt: now }).where(eq(refreshTokens.id, row.id));
    const next = await issueRefreshToken(tx as unknown as Db, row.userId, { familyId: row.familyId, userAgent: userAgent ?? row.userAgent });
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
  if (result.kind === 'blocked') throw new AuthError('blocked');
  if (result.kind === 'invalid') throw new AuthError('invalid_refresh');
  return result;
}

export async function familyOfToken(db: Db, token: string | undefined) {
  if (!token) return null;
  const [row] = await db.select({ familyId: refreshTokens.familyId, userId: refreshTokens.userId }).from(refreshTokens).where(eq(refreshTokens.tokenHash, sha256(token)));
  return row ?? null;
}

export async function revokeFamily(db: Db, userId: string, familyId: string) {
  const rows = await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id });
  return rows.length > 0;
}

export async function revokeFamilyByToken(db: Db, token: string) {
  const row = await familyOfToken(db, token);
  if (row) await revokeFamily(db, row.userId, row.familyId);
}

/** Cierra todas las sesiones del usuario salvo la indicada (null = todas). */
export async function revokeOtherFamilies(db: Db, userId: string, keepFamilyId: string | null) {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt), keepFamilyId ? ne(refreshTokens.familyId, keepFamilyId) : undefined));
}

/** Sesiones abiertas (una por dispositivo): inicio, último uso y User-Agent más reciente. */
export async function listSessions(db: Db, userId: string, now: Date = new Date()) {
  return db
    .select({
      familyId: refreshTokens.familyId,
      createdAt: sql<Date>`min(${refreshTokens.createdAt})`.mapWith(refreshTokens.createdAt),
      lastUsedAt: sql<Date>`max(${refreshTokens.createdAt})`.mapWith(refreshTokens.createdAt),
      userAgent: sql<string | null>`(array_agg(${refreshTokens.userAgent} order by ${refreshTokens.createdAt} desc))[1]`,
    })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, now)))
    .groupBy(refreshTokens.familyId)
    .having(sql`bool_or(${refreshTokens.usedAt} is null)`)
    .orderBy(desc(sql`max(${refreshTokens.createdAt})`));
}

export async function changePassword(db: Db, userId: string, current: string, next: string) {
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) throw new AuthError('invalid_credentials');
  // Quien solo entra con Google (sin contraseña) puede poner una primera contraseña sin la actual.
  if (user.passwordHash && !(await argon2.verify(user.passwordHash, current).catch(() => false))) throw new AuthError('invalid_credentials');
  await db.update(users).set({ passwordHash: await hashPassword(next), updatedAt: new Date() }).where(eq(users.id, userId));
}
