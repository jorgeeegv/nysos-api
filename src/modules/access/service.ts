import { and, asc, count, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { accessRequests, userIdentities, users } from '../../db/schema/index.js';
import { pushToUser, type Vapid } from '../reminders/push.js';

/** Tope de solicitudes pendientes: evita que alguien llene la tabla (o el móvil de avisos) con altas falsas. */
export const MAX_PENDING_REQUESTS = 50;

/** Un aviso de acceso sigue siendo útil al día siguiente (el móvil del administrador puede estar apagado). */
const REQUEST_PUSH_TTL_S = 24 * 3600;

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };

export type AccessRequestInput =
  | { method: 'google'; email: string; subject: string; userAgent?: string | null }
  | { method: 'password'; email: string; passwordHash: string; userAgent?: string | null };

export type AccessOutcome = 'pending' | 'rejected';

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

  const notifyOwner = async (id: string, email: string, method: AccessRequestInput['method']) => {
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
          body: `${email} quiere entrar en Cultus${method === 'google' ? ' con Google' : ''}. Pulsa para revisarla.`,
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
  const notifyInBackground = (id: string, email: string, method: AccessRequestInput['method']) =>
    void notifyOwner(id, email, method).catch((err: unknown) => opts.log.warn({ err }, 'access request push failed'));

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
      const key = input.method === 'google' ? `google:${input.subject}` : `password:${email}`;
      const passwordHash = input.method === 'password' ? input.passwordHash : null;
      const userAgent = input.userAgent?.slice(0, 512) ?? null;

      const [existing] = await db.select().from(accessRequests).where(eq(accessRequests.key, key));
      if (existing?.status === 'rejected') return 'rejected';
      if (existing) {
        // Pendiente (o aprobada cuyo usuario se borró después): vuelve a pendiente con los datos del último intento.
        await db
          .update(accessRequests)
          .set({ status: 'pending', email, passwordHash, userAgent, attempts: existing.attempts + 1, lastAttemptAt: new Date(), decidedAt: null })
          .where(eq(accessRequests.id, existing.id));
        // Repetir el intento no vuelve a avisar; volver a pedir acceso tras haberlo tenido, sí.
        if (existing.status === 'approved') notifyInBackground(existing.id, email, input.method);
        return 'pending';
      }

      const [{ value: pending } = { value: 0 }] = await db.select({ value: count() }).from(accessRequests).where(eq(accessRequests.status, 'pending'));
      if (pending >= MAX_PENDING_REQUESTS) {
        opts.log.warn({ pending }, 'access request dropped: too many pending');
        return 'pending';
      }
      const inserted = await db
        .insert(accessRequests)
        .values({ key, method: input.method, email, subject: input.method === 'google' ? input.subject : null, passwordHash, userAgent })
        .onConflictDoNothing()
        .returning({ id: accessRequests.id });
      if (inserted[0]) notifyInBackground(inserted[0].id, email, input.method);
      return 'pending';
    },
  };
}

/** Las pendientes primero (orden del enum): el límite nunca las deja fuera. */
export async function listAccessRequests(db: Db, statuses: ('pending' | 'approved' | 'rejected')[]) {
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
    .where(inArray(accessRequests.status, statuses))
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
      .where(and(eq(accessRequests.id, id), inArray(accessRequests.status, ['pending', 'rejected'])))
      .for('update');
    if (!req) throw new DecisionFailure('not_found');

    const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.email, req.email));
    // Aprobar un alta nunca da acceso a una cuenta que ya existe: su dueño vincula Google desde Cuenta › Seguridad.
    if (user) throw new DecisionFailure('email_taken');
    const [created] = await tx.insert(users).values({ email: req.email, passwordHash: req.passwordHash }).returning({ id: users.id });
    const userId = created!.id;
    if (req.method === 'google' && req.subject) {
      const linked = await tx
        .insert(userIdentities)
        .values({ userId, provider: 'google', subject: req.subject, email: req.email })
        .onConflictDoNothing()
        .returning({ id: userIdentities.id });
      // Esa cuenta de Google ya es de otro usuario.
      if (linked.length === 0) throw new DecisionFailure('email_taken');
    }
    await tx.update(accessRequests).set({ status: 'approved', decidedAt: new Date(), passwordHash: null }).where(eq(accessRequests.id, req.id));
  });
}

export async function rejectAccessRequest(db: Db, id: string): Promise<DecisionError | null> {
  const rows = await db
    .update(accessRequests)
    .set({ status: 'rejected', decidedAt: new Date(), passwordHash: null })
    .where(and(eq(accessRequests.id, id), eq(accessRequests.status, 'pending')))
    .returning({ id: accessRequests.id });
  return rows.length > 0 ? null : 'not_found';
}
