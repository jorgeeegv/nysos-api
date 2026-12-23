import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, asc, count, desc, eq, inArray, isNull, max, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { accessRequests, pushSubscriptions, refreshTokens, userIdentities, users } from '../../db/schema/index.js';
import { pushToUser, type Vapid } from '../reminders/push.js';

/** Tope de solicitudes pendientes: evita que alguien llene la tabla (o el móvil de avisos) con altas falsas. */
export const MAX_PENDING_REQUESTS = 50;

/** Un aviso de acceso sigue siendo útil al día siguiente (el móvil del administrador puede estar apagado). */
const REQUEST_PUSH_TTL_S = 24 * 3600;

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };

/**
 * Solo Google, que verifica el email. Las solicitudes antiguas con contraseña (email sin verificar, la clave la pudo elegir
 * cualquiera) ya no se crean, no se muestran y no se pueden aprobar.
 */
export type AccessRequestInput = { email: string; subject: string; userAgent?: string | null };
const viaGoogle = eq(accessRequests.method, 'google');

export type AccessOutcome = 'pending' | 'rejected' | 'blocked';
export type AccessStatus = (typeof accessRequests.status.enumValues)[number];

/**
 * Control de altas. Con OWNER_EMAIL solo ese email crea usuario por sí mismo; el resto pide acceso y el
 * administrador (el usuario con ese email) decide en Ajustes. Sin OWNER_EMAIL no hay administrador (modo desarrollo).
 */
export interface AccessControl {
  ownerEmail: string | null;
  isOwnerEmail(email: string | null | undefined): boolean;
  isAdmin(userId: string): Promise<boolean>;
  request(input: AccessRequestInput): Promise<AccessOutcome>;
}

export function accessControl(db: Db, opts: { ownerEmail?: string; vapid: Vapid | null; appOrigin: string; log: Log }): AccessControl {
  const ownerEmail = opts.ownerEmail?.toLowerCase() ?? null;

  const notifyOwner = async (id: string, email: string) => {
    if (!ownerEmail || !opts.vapid) return;
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, ownerEmail));
    if (!owner) {
      opts.log.warn({ requestId: id }, 'access request without owner account: nobody to notify');
      return;
    }
    const url = new URL('/cuenta', opts.appOrigin);
    url.hash = 'solicitudes';
    const res = await pushToUser(
      db,
      opts.vapid,
      owner.id,
      {
        web_push: 8030,
        notification: {
          title: '🔐 Solicitud de acceso',
          body: `${email} quiere entrar en Cultus con Google. Pulsa para revisarla.`,
          navigate: url.toString(),
          lang: 'es-ES',
          dir: 'ltr',
          // Una etiqueta por solicitud: con la misma, un aviso sustituiría al anterior sin leer.
          tag: `access-request-${id}`,
        },
      },
      opts.log,
      { ttlSeconds: REQUEST_PUSH_TTL_S },
    );
    opts.log.info({ requestId: id, sent: res.sent, removed: res.removed }, 'access request push sent');
  };
  const notifyInBackground = (id: string, email: string) =>
    void notifyOwner(id, email).catch((err: unknown) => opts.log.warn({ err }, 'access request push failed'));

  return {
    ownerEmail,
    isOwnerEmail: (email) => !!ownerEmail && email?.toLowerCase() === ownerEmail,

    async isAdmin(userId) {
      if (!ownerEmail) return false;
      const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId));
      return user?.email === ownerEmail;
    },

    async request(input) {
      const email = input.email.toLowerCase();
      const key = `google:${input.subject}`;
      const userAgent = input.userAgent?.slice(0, 512) ?? null;

      const [existing] = await db.select().from(accessRequests).where(eq(accessRequests.key, key));
      if (existing?.status === 'rejected' || existing?.status === 'blocked') return existing.status;
      if (existing) {
        // Pendiente (o aprobada cuyo usuario se borró después): vuelve a pendiente con los datos del último intento.
        await db
          .update(accessRequests)
          .set({ status: 'pending', email, userAgent, attempts: existing.attempts + 1, lastAttemptAt: new Date(), decidedAt: null })
          .where(eq(accessRequests.id, existing.id));
        // Repetir el intento no vuelve a avisar; volver a pedir acceso tras haberlo tenido, sí.
        if (existing.status === 'approved') notifyInBackground(existing.id, email);
        return 'pending';
      }

      const [{ value: pending } = { value: 0 }] = await db.select({ value: count() }).from(accessRequests).where(and(viaGoogle, eq(accessRequests.status, 'pending')));
      if (pending >= MAX_PENDING_REQUESTS) {
        opts.log.warn({ pending }, 'access request dropped: too many pending');
        return 'pending';
      }
      const inserted = await db
        .insert(accessRequests)
        .values({ key, method: 'google', email, subject: input.subject, userAgent })
        .onConflictDoNothing()
        .returning({ id: accessRequests.id });
      if (inserted[0]) notifyInBackground(inserted[0].id, email);
      return 'pending';
    },
  };
}

/** Las pendientes primero (orden del enum): el límite nunca las deja fuera. */
export async function listAccessRequests(db: Db, statuses: AccessStatus[]) {
  return db
    .select({
      id: accessRequests.id,
      method: accessRequests.method,
      email: accessRequests.email,
      userAgent: accessRequests.userAgent,
      status: accessRequests.status,
      attempts: accessRequests.attempts,
      createdAt: accessRequests.createdAt,
      lastAttemptAt: accessRequests.lastAttemptAt,
      decidedAt: accessRequests.decidedAt,
    })
    .from(accessRequests)
    .where(and(viaGoogle, inArray(accessRequests.status, statuses)))
    .orderBy(asc(accessRequests.status), desc(accessRequests.lastAttemptAt))
    .limit(100);
}

export type DecisionError = 'not_found' | 'email_taken';

class DecisionFailure extends Error {
  constructor(readonly code: DecisionError) {
    super(code);
  }
}

/** Aprueba: crea el usuario (con su cuenta de Google vinculada) y marca la solicitud. */
export async function approveAccessRequest(db: Db, id: string): Promise<DecisionError | null> {
  try {
    await approveInTransaction(db, id);
    return null;
  } catch (err) {
    if (err instanceof DecisionFailure) return err.code;
    throw err;
  }
}

/** Cualquier fallo lanza para deshacer la transacción entera (nunca queda un usuario a medias). */
async function approveInTransaction(db: Db, id: string) {
  await db.transaction(async (tx) => {
    const [req] = await tx
      .select()
      .from(accessRequests)
      .where(and(eq(accessRequests.id, id), viaGoogle, inArray(accessRequests.status, ['pending', 'rejected'])))
      .for('update');
    if (!req?.subject) throw new DecisionFailure('not_found');

    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.email, req.email));
    // Aprobar un alta nunca da acceso a una cuenta que ya existe: su dueño vincula Google desde Cuenta › Seguridad.
    if (user) throw new DecisionFailure('email_taken');
    const [created] = await tx.insert(users).values({ email: req.email, passwordHash: null }).returning({ id: users.id });
    const linked = await tx
      .insert(userIdentities)
      .values({ userId: created!.id, provider: 'google', subject: req.subject, email: req.email })
      .onConflictDoNothing()
      .returning({ id: userIdentities.id });
    // Esa cuenta de Google ya es de otro usuario.
    if (linked.length === 0) throw new DecisionFailure('email_taken');
    await tx.update(accessRequests).set({ status: 'approved', decidedAt: new Date(), passwordHash: null }).where(eq(accessRequests.id, req.id));
  });
}

/** Cambia el estado de una solicitud si está en uno de los de partida. */
async function moveAccessRequest(db: Db, id: string, from: AccessStatus[], to: AccessStatus): Promise<DecisionError | null> {
  const rows = await db
    .update(accessRequests)
    .set({ status: to, decidedAt: to === 'pending' ? null : new Date(), passwordHash: null })
    .where(and(eq(accessRequests.id, id), viaGoogle, inArray(accessRequests.status, from)))
    .returning({ id: accessRequests.id });
  return rows.length > 0 ? null : 'not_found';
}

export const rejectAccessRequest = (db: Db, id: string) => moveAccessRequest(db, id, ['pending'], 'rejected');
/** Bloqueada no se puede aprobar: antes hay que desbloquearla, y vuelve a quedar pendiente. */
export const blockAccessRequest = (db: Db, id: string) => moveAccessRequest(db, id, ['pending', 'rejected'], 'blocked');
export const unblockAccessRequest = (db: Db, id: string) => moveAccessRequest(db, id, ['blocked'], 'pending');

/** Usuarios con cuenta, sin el administrador. `lastSeenAt` es la última renovación de sesión en cualquier dispositivo. */
export async function listUsers(db: Db, ownerEmail: string) {
  return db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      createdAt: users.createdAt,
      blockedAt: users.blockedAt,
      lastSeenAt: max(refreshTokens.createdAt),
    })
    .from(users)
    .leftJoin(refreshTokens, eq(refreshTokens.userId, users.id))
    .where(ne(users.email, ownerEmail))
    .groupBy(users.id)
    .orderBy(asc(users.email));
}

/** Bloquea: cierra sus sesiones y deja de recibir avisos. Sus datos se conservan por si se le desbloquea. */
export async function blockUser(db: Db, id: string) {
  return db.transaction(async (tx) => {
    const rows = await tx.update(users).set({ blockedAt: new Date() }).where(and(eq(users.id, id), isNull(users.blockedAt))).returning({ id: users.id });
    if (rows.length === 0) return;
    await tx.update(refreshTokens).set({ revokedAt: new Date() }).where(and(eq(refreshTokens.userId, id), isNull(refreshTokens.revokedAt)));
    await tx.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, id));
  });
}

export async function unblockUser(db: Db, id: string) {
  await db.update(users).set({ blockedAt: null }).where(eq(users.id, id));
}

/**
 * Borra un usuario y todos sus datos (cascada desde users). Puede volver a pedir acceso, salvo que estuviera bloqueado:
 * entonces su cuenta de Google queda como solicitud bloqueada, para que eliminarlo no le levante el bloqueo.
 */
export async function deleteUser(db: Db, dataDir: string | undefined, user: { id: string; email: string }) {
  // Los ficheros primero: si fallan, la cuenta sigue y se puede reintentar.
  if (dataDir) await rm(join(dataDir, 'garmin', user.id), { recursive: true, force: true });
  await db.transaction(async (tx) => {
    const [row] = await tx.select({ blockedAt: users.blockedAt }).from(users).where(eq(users.id, user.id)).for('update');
    const identities = await tx.select({ subject: userIdentities.subject, email: userIdentities.email }).from(userIdentities).where(eq(userIdentities.userId, user.id));
    const keys = identities.map((i) => `google:${i.subject}`);
    await tx.delete(accessRequests).where(and(eq(accessRequests.email, user.email), ne(accessRequests.status, 'blocked')));
    if (keys.length > 0) await tx.delete(accessRequests).where(inArray(accessRequests.key, keys));
    if (row?.blockedAt && identities.length > 0) {
      await tx
        .insert(accessRequests)
        .values(identities.map((i) => ({ key: `google:${i.subject}`, method: 'google' as const, email: i.email ?? user.email, subject: i.subject, status: 'blocked' as const, decidedAt: row.blockedAt })));
    }
    await tx.delete(users).where(eq(users.id, user.id));
  });
}
