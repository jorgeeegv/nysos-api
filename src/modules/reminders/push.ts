import { and, eq, inArray, ne, or, isNull } from 'drizzle-orm';
import { sendNotification, WebPushError, type PushSubscription } from 'web-push';
import type { Db } from '../../db/client.js';
import { pushSubscriptions, supplementReminders, workerHeartbeats } from '../../db/schema/index.js';
import { isPushEndpoint } from './push-hosts.js';
import { dueDay, reminderPayload } from './schedule.js';

export const SUPPLEMENT_REMINDERS_JOB = 'supplement-reminders';

export type Vapid = { subject: string; publicKey: string; privateKey: string };
type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };

export type PushResult = { host: string; ok: boolean; status: number | null; reason: string | null };

/** Motivo legible de un fallo: Apple y FCM devuelven JSON con `reason`/`error`; si no, el texto o el mensaje. */
export function failureReason(err: unknown): { status: number | null; reason: string } {
  if (err instanceof WebPushError) {
    let reason = err.body?.trim() || err.message;
    try {
      const j = JSON.parse(err.body) as { reason?: string; error?: { message?: string } };
      reason = j.reason ?? j.error?.message ?? reason;
    } catch {
      /* body no es JSON */
    }
    return { status: err.statusCode, reason: reason.slice(0, 300) };
  }
  return { status: null, reason: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
}

/**
 * Send one push to every device of the user and record the outcome on each subscription (for the PWA's diagnostics).
 * Subscriptions the push service no longer knows (404/410) are deleted.
 */
export async function pushToUser(db: Db, vapid: Vapid, userId: string, payload: object, log: Log, { ttlSeconds = 3600 }: { ttlSeconds?: number } = {}): Promise<{ sent: number; removed: number; results: PushResult[] }> {
  const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  let sent = 0;
  let removed = 0;
  const results: PushResult[] = [];
  const body = JSON.stringify(payload);
  for (const s of subs) {
    if (!isPushEndpoint(s.endpoint)) {
      // Guardada antes de limitar los hosts: no se llama.
      removed++;
      await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, s.id));
      continue;
    }
    const host = new URL(s.endpoint).host;
    const target: PushSubscription = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
    const now = new Date();
    try {
      // TTL: si el móvil está apagado, por defecto el aviso pierde sentido pasada 1 h. urgency high: que iOS no lo retrase.
      const res = await sendNotification(target, body, { vapidDetails: vapid, TTL: ttlSeconds, urgency: 'high', timeout: 10_000 });
      sent++;
      results.push({ host, ok: true, status: res.statusCode, reason: null });
      await db.update(pushSubscriptions).set({ lastSuccessAt: now, lastAttemptAt: now, lastStatus: res.statusCode, lastError: null }).where(eq(pushSubscriptions.id, s.id));
    } catch (err) {
      const { status, reason } = failureReason(err);
      results.push({ host, ok: false, status, reason });
      if (status === 404 || status === 410) {
        removed++;
        await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, s.id));
      } else {
        await db.update(pushSubscriptions).set({ lastAttemptAt: now, lastStatus: status, lastError: reason }).where(eq(pushSubscriptions.id, s.id));
      }
      log.warn({ status, host, reason }, 'web push failed');
    }
  }
  return { sent, removed, results };
}

/** Marca que un job del worker ha hecho su pasada. */
export async function heartbeat(db: Db, job: string, at = new Date()) {
  await db.insert(workerHeartbeats).values({ job, lastRunAt: at }).onConflictDoUpdate({ target: workerHeartbeats.job, set: { lastRunAt: at } });
}

/**
 * One pass of the reminder job (every minute from the worker). Reminders due at the same moment for one user
 * are grouped into a single notification. The day is claimed with a conditional UPDATE first, so two workers
 * (or a retry) never send the same reminder twice.
 */
export async function dispatchSupplementReminders(db: Db, vapid: Vapid, appOrigin: string, log: Log, now = new Date()) {
  const rows = await db
    .select()
    .from(supplementReminders)
    .where(and(eq(supplementReminders.enabled, true), inArray(supplementReminders.userId, db.select({ id: pushSubscriptions.userId }).from(pushSubscriptions))));

  const byUser = new Map<string, { day: string; rows: typeof rows }>();
  for (const r of rows) {
    const day = dueDay(r, now);
    if (!day) continue;
    const [claimed] = await db
      .update(supplementReminders)
      .set({ lastSentOn: day })
      .where(and(eq(supplementReminders.id, r.id), or(isNull(supplementReminders.lastSentOn), ne(supplementReminders.lastSentOn, day)), or(isNull(supplementReminders.takenOn), ne(supplementReminders.takenOn, day))))
      .returning({ id: supplementReminders.id });
    if (!claimed) continue;
    const entry = byUser.get(r.userId) ?? { day, rows: [] };
    entry.rows.push(r);
    byUser.set(r.userId, entry);
  }

  for (const [userId, { day, rows: due }] of byUser) {
    const res = await pushToUser(db, vapid, userId, reminderPayload(appOrigin, day, due), log);
    log.info({ userId, reminders: due.length, sent: res.sent, removed: res.removed }, 'supplement reminders sent');
  }
  await heartbeat(db, SUPPLEMENT_REMINDERS_JOB, now);
  return { users: byUser.size };
}

