import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { and, eq, gte, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Db } from '../../db/client.js';
import { accounts, financeIngestTokens, transactions } from '../../db/schema/index.js';
import { afterTransactionInBackground, type Notifier } from './notify.js';
import { cleanMerchant, parseAmountCents, parseNotificationText } from './parse.js';

/** Prefijo reconocible (como `ghp_` en GitHub) para detectar el token si se filtra en un log o un repo. */
const TOKEN_PREFIX = 'nyf_';
/** Un mismo pago puede llegar dos veces (Cartera + notificación del banco): se ignora el repetido en esta ventana. */
export const DEDUPE_WINDOW_MS = 15 * 60_000;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
export const newIngestToken = () => TOKEN_PREFIX + randomBytes(32).toString('base64url');

/**
 * Cuerpo del Atajo. Dos formas:
 *  - Cartera (disparador «Transacción»): `amount` (texto tal cual, p. ej. «12,34 €»), `merchant`, `card`.
 *  - Notificación del banco (disparador «Notificación»): `text` con el cuerpo de la push.
 * `account` elige cuenta por nombre (p. ej. «Cobee»); si no, la cuenta por defecto del token.
 */
const IngestIn = z
  .object({
    amount: z.union([z.number(), z.string().max(60)]).optional(),
    merchant: z.string().max(120).optional(),
    card: z.string().max(80).optional(),
    text: z.string().max(1000).optional(),
    kind: z.enum(['income', 'expense']).optional(),
    account: z.string().max(80).optional(),
    date: z.iso.date().optional(),
    currency: z.string().length(3).toUpperCase().default('EUR'),
  })
  .refine((b) => b.amount !== undefined || b.text, { message: 'amount or text is required' });

const IngestOut = z.object({ id: z.uuid(), duplicate: z.boolean(), kind: z.enum(['income', 'expense']), amountCents: z.number(), merchant: z.string().nullable(), accountId: z.uuid() });
const ErrorBody = z.object({ error: z.string() });

function todayIn(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

type Opts = { db: Db; notifier: Notifier; timeZone: string };

/** Webhook de ingesta para Atajos de iOS. Autenticado con el token del usuario, no con la sesión de la PWA. */
export const financeIngestRoutes: FastifyPluginAsyncZod<Opts> = async (app, { db, notifier, timeZone }) => {
  app.post(
    '/ingest',
    {
      config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
      schema: {
        tags: ['finance'],
        body: IngestIn,
        response: { 200: IngestOut, 201: IngestOut, 401: ErrorBody, 422: ErrorBody },
      },
    },
    async (req, reply) => {
      const auth = req.headers.authorization ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!token.startsWith(TOKEN_PREFIX)) return reply.code(401).send({ error: 'Falta el token de ingesta (Authorization: Bearer nyf_…).' });
      // Se busca por SHA-256: la comparación no depende del token en claro y la BD nunca lo guarda.
      const [cred] = await db.select().from(financeIngestTokens).where(eq(financeIngestTokens.tokenHash, hashToken(token)));
      if (!cred) return reply.code(401).send({ error: 'Token de ingesta no válido.' });
      const userId = cred.userId;
      const body = req.body;

      // Importe, tipo y comercio: lo estructurado (Cartera) manda; el texto de la notificación rellena lo que falte.
      const fromText = body.text ? parseNotificationText(body.text) : null;
      const signed = body.amount !== undefined ? parseAmountCents(body.amount) : null;
      const amountCents = signed !== null ? Math.abs(signed) : fromText?.amountCents;
      if (!amountCents) return reply.code(422).send({ error: 'No se ha podido leer el importe.' });
      // Cartera da los cargos en positivo y las devoluciones en negativo.
      const kind = body.kind ?? (signed !== null ? (signed < 0 ? 'income' : 'expense') : (fromText?.kind ?? 'expense'));
      const merchant = body.merchant?.trim() ? cleanMerchant(body.merchant) : (fromText?.merchant ?? null);

      const userAccounts = await db.select({ id: accounts.id, name: accounts.name, archived: accounts.archived }).from(accounts).where(eq(accounts.userId, userId));
      const active = userAccounts.filter((a) => !a.archived);
      const wanted = (body.account ?? body.card)?.trim().toLowerCase();
      const accountId =
        (wanted && active.find((a) => a.name.toLowerCase() === wanted || wanted.includes(a.name.toLowerCase()))?.id) ||
        cred.defaultAccountId ||
        (active.length === 1 ? active[0]!.id : null);
      if (!accountId) return reply.code(422).send({ error: 'No sé a qué cuenta asignarlo: elige una cuenta por defecto en Ajustes o envía «account».' });

      const occurredOn = body.date ?? todayIn(timeZone);
      const note = [body.card && `Tarjeta: ${body.card}`, body.text && body.text.slice(0, 400)].filter(Boolean).join('\n') || null;

      const result = await db.transaction(async (tx) => {
        // Serializa las entradas del mismo usuario para que dos Atajos simultáneos no creen el mismo movimiento dos veces.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'ingest:' + userId}, 0))`);
        const [dupe] = await tx
          .select()
          .from(transactions)
          .where(
            and(
              eq(transactions.userId, userId),
              eq(transactions.source, 'shortcut'),
              eq(transactions.kind, kind),
              eq(transactions.amountCents, amountCents),
              eq(transactions.occurredOn, occurredOn),
              gte(transactions.createdAt, new Date(Date.now() - DEDUPE_WINDOW_MS)),
            ),
          )
          .limit(1);
        if (dupe) {
          // Si el repetido trae el comercio y el primero no, se completa.
          if (!dupe.merchant && merchant) await tx.update(transactions).set({ merchant }).where(eq(transactions.id, dupe.id));
          return { row: { ...dupe, merchant: dupe.merchant ?? merchant }, duplicate: true };
        }
        const [row] = await tx
          .insert(transactions)
          .values({ userId, kind, amountCents, currency: body.currency, occurredOn, accountId, merchant, note, status: 'pending', source: 'shortcut' })
          .returning();
        return { row: row!, duplicate: false };
      });
      await db.update(financeIngestTokens).set({ lastUsedAt: new Date() }).where(eq(financeIngestTokens.userId, userId));

      if (!result.duplicate) afterTransactionInBackground(notifier, result.row, { announce: true });
      const out = { id: result.row.id, duplicate: result.duplicate, kind, amountCents, merchant: result.row.merchant, accountId: result.row.accountId };
      return reply.code(result.duplicate ? 200 : 201).send(out);
    },
  );
};
