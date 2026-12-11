import { and, eq, inArray, ne, or, isNull } from 'drizzle-orm';
import { sendNotification, WebPushError, type PushSubscription } from 'web-push';
import type { Db } from '../../db/client.js';
import { pushSubscriptions, supplementReminders } from '../../db/schema/index.js';
import { dueDay, reminderPayload } from './schedule.js';

export type Vapid = { subject: string; publicKey: string; privateKey: string };
type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };

/** Send one push to every device of the user. Subscriptions the push service no longer knows (404/410) are deleted. */
export async function pushToUser(db: Db, vapid: Vapid, userId: string, payload: object, log: Log): Promise<{ sent: number; removed: number }> {
  const subs = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
  let sent = 0;
  let removed = 0;
  const body = JSON.stringify(payload);
  for (const s of subs) {
    const target: PushSubscription = { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } };
    try {
      // TTL: si el móvil está apagado, el aviso pierde sentido pasada 1 h. urgency high: que iOS no lo retrase.
      await sendNotification(target, body, { vapidDetails: vapid, TTL: 3600, urgency: 'high', timeout: 10_000 });
      sent++;
      await db.update(pushSubscriptions).set({ lastSuccessAt: new Date() }).where(eq(pushSubscriptions.id, s.id));
    } catch (err) {
      const status = err instanceof WebPushError ? err.statusCode : undefined;
      if (status === 404 || status === 410) {
        removed++;
        await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, s.id));
      } else {
        log.warn({ status, host: new URL(s.endpoint).host, err: err instanceof Error ? err.message : String(err) }, 'web push failed');
      }
    }
  }
  return { sent, removed };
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
    log.info({ userId, reminders: due.length, ...res }, 'supplement reminders sent');
  }
  return { users: byUser.size };
}

