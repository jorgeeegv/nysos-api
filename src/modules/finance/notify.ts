import { and, eq, gte, lt, or, isNull, ne, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { accounts, budgets, financeNotifySettings, transactions } from '../../db/schema/index.js';
import { pushToUser, type Vapid } from '../reminders/push.js';
import { formatEuros } from './parse.js';

type Log = { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
export type Notifier = { db: Db; vapid: Vapid | null; appOrigin: string; log: Log };

/** Umbrales del aviso de presupuesto: nivel 1 al 80 % del tope, nivel 2 al superarlo. */
export const BUDGET_WARN_RATIO = 0.8;

export async function getNotifySettings(db: Db, userId: string) {
  const [row] = await db.select().from(financeNotifySettings).where(eq(financeNotifySettings.userId, userId));
  return row ?? { userId, newTransactions: true, budget: true, budgetAlertMonth: null, budgetAlertLevel: 0 };
}

type Tx = typeof transactions.$inferSelect;

/** Aviso de movimiento que ha entrado solo (Atajo). Al pulsarlo se abre Finanzas con el movimiento para revisarlo. */
export function newTransactionPayload(appOrigin: string, tx: Pick<Tx, 'id' | 'kind' | 'amountCents' | 'currency' | 'merchant'>, accountName: string | null) {
  const amount = formatEuros(tx.amountCents, tx.currency);
  const income = tx.kind === 'income';
  const url = new URL('/finanzas', appOrigin);
  url.searchParams.set('revisar', tx.id);
  return {
    web_push: 8030,
    notification: {
      title: income ? `💶 +${amount}${tx.merchant ? ` · ${tx.merchant}` : ''}` : `💸 −${amount}${tx.merchant ? ` · ${tx.merchant}` : ''}`,
      body: `${accountName ? `${accountName} · ` : ''}Pulsa para revisarlo y ponerle categoría.`,
      navigate: url.toString(),
      lang: 'es-ES',
      dir: 'ltr',
      silent: false,
      tag: `tx-${tx.id}`,
    },
  };
}

export function budgetPayload(appOrigin: string, level: 1 | 2, spentCents: number, limitCents: number) {
  const pct = Math.round((spentCents / limitCents) * 100);
  const left = limitCents - spentCents;
  return {
    web_push: 8030,
    notification: {
      title: level === 2 ? '🚨 Has superado el presupuesto del mes' : `⚠️ Llevas el ${pct} % del presupuesto`,
      body:
        level === 2
          ? `Gastado ${formatEuros(spentCents)} de ${formatEuros(limitCents)} (${formatEuros(-left)} por encima).`
          : `Gastado ${formatEuros(spentCents)} de ${formatEuros(limitCents)}. Te quedan ${formatEuros(left)}.`,
      navigate: new URL('/finanzas', appOrigin).toString(),
      lang: 'es-ES',
      dir: 'ltr',
      silent: false,
      tag: 'budget',
    },
  };
}

function monthRange(month: string) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return { start: `${month}-01`, next: m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01` };
}

/**
 * Comprueba el gasto del mes de `month` contra el tope y avisa una sola vez por nivel y mes.
 * El nivel se reclama con un UPDATE condicional, así dos movimientos simultáneos no mandan dos avisos.
 * Si el gasto baja (p. ej. se borra un movimiento) no se «desavisa»: el siguiente aviso del mes sería el de nivel 2.
 */
export async function checkBudget(n: Notifier, userId: string, month: string): Promise<0 | 1 | 2> {
  if (!n.vapid) return 0;
  const settings = await getNotifySettings(n.db, userId);
  if (!settings.budget) return 0;
  const [budget] = await n.db.select().from(budgets).where(eq(budgets.userId, userId));
  if (!budget || budget.spendLimitCents <= 0) return 0;

  const { start, next } = monthRange(month);
  const [row] = await n.db
    .select({ spent: sql<string>`coalesce(sum(${transactions.amountCents}), 0)` })
    .from(transactions)
    .where(and(eq(transactions.userId, userId), eq(transactions.kind, 'expense'), gte(transactions.occurredOn, start), lt(transactions.occurredOn, next)));
  const spent = Number(row?.spent ?? 0);
  const level: 0 | 1 | 2 = spent > budget.spendLimitCents ? 2 : spent >= budget.spendLimitCents * BUDGET_WARN_RATIO ? 1 : 0;
  if (level === 0) return 0;

  await n.db.insert(financeNotifySettings).values({ userId }).onConflictDoNothing();
  const [claimed] = await n.db
    .update(financeNotifySettings)
    .set({ budgetAlertMonth: month, budgetAlertLevel: level })
    .where(
      and(
        eq(financeNotifySettings.userId, userId),
        or(isNull(financeNotifySettings.budgetAlertMonth), ne(financeNotifySettings.budgetAlertMonth, month), lt(financeNotifySettings.budgetAlertLevel, level)),
      ),
    )
    .returning({ userId: financeNotifySettings.userId });
  if (!claimed) return 0;

  const res = await pushToUser(n.db, n.vapid, userId, budgetPayload(n.appOrigin, level, spent, budget.spendLimitCents), n.log);
  n.log.info({ userId, month, level, ...res }, 'budget alert sent');
  return level;
}

/** Tras guardar un movimiento: aviso de «nuevo movimiento» (solo si entró solo) y aviso de presupuesto si es un gasto. */
export async function afterTransaction(n: Notifier, tx: Tx, opts: { announce: boolean }) {
  if (opts.announce && n.vapid) {
    const settings = await getNotifySettings(n.db, tx.userId);
    if (settings.newTransactions) {
      const [acc] = await n.db.select({ name: accounts.name }).from(accounts).where(eq(accounts.id, tx.accountId));
      const res = await pushToUser(n.db, n.vapid, tx.userId, newTransactionPayload(n.appOrigin, tx, acc?.name ?? null), n.log);
      n.log.info({ userId: tx.userId, txId: tx.id, ...res }, 'transaction push sent');
    }
  }
  if (tx.kind === 'expense') await checkBudget(n, tx.userId, tx.occurredOn.slice(0, 7));
}

/** Lanza `afterTransaction` sin hacer esperar a la respuesta (los Atajos de iOS cortan las automatizaciones lentas). */
export function afterTransactionInBackground(n: Notifier, tx: Tx, opts: { announce: boolean }) {
  setImmediate(() => {
    afterTransaction(n, tx, opts).catch((err: unknown) => n.log.warn({ err: err instanceof Error ? err.message : String(err), txId: tx.id }, 'finance notify failed'));
  });
}
