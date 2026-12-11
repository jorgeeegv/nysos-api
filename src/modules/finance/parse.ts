/**
 * Lectura de lo que envía un Atajo de iOS. Es tolerante a propósito: el disparador «Transacción» de Cartera
 * entrega el importe como texto con formato local («12,34 €», «-1.234,56 €», «€12.34») y el disparador
 * «Notificación» solo da el texto de la push del banco. Todo lo que entra así se guarda como pendiente de revisar.
 */

/** Importe en céntimos (con signo) a partir de un número o un texto con formato español o inglés. */
export function parseAmountCents(input: number | string): number | null {
  if (typeof input === 'number') return Number.isFinite(input) ? Math.round(input * 100) : null;
  const raw = input.trim();
  const firstDigit = raw.search(/\d/);
  const negative = /[-−–(]/.test(raw.slice(0, Math.max(firstDigit, 0)));
  let s = raw.replace(/[^\d.,]/g, '');
  if (!/\d/.test(s)) return null;

  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let decimalSep: '.' | ',' | null = null;
  if (lastDot >= 0 && lastComma >= 0) decimalSep = lastDot > lastComma ? '.' : ',';
  else if (lastComma >= 0) decimalSep = /,\d{1,2}$/.test(s) ? ',' : null;
  else if (lastDot >= 0) decimalSep = /\.\d{1,2}$/.test(s) && (s.match(/\./g) ?? []).length === 1 ? '.' : null;

  if (decimalSep) {
    const thousands = decimalSep === '.' ? ',' : '.';
    s = s.split(thousands).join('').replace(decimalSep, '.');
  } else {
    s = s.replace(/[.,]/g, '');
  }
  const value = Number(s);
  if (!Number.isFinite(value)) return null;
  const cents = Math.round(value * 100);
  return negative ? -cents : cents;
}

const AMOUNT_RE = /([-−–+]?\s?(?:€\s?)?\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?|[-−–+]?\s?(?:€\s?)?\d+(?:[.,]\d{1,2})?)\s?(€|EUR|euros?)?/gi;
const INCOME_RE = /\b(ingreso|abono|n[oó]mina|recibid[oa]s?|has recibido|te han (?:enviado|pagado|ingresado)|devoluci[oó]n|reembolso|transferencia entrante)\b/i;

export type ParsedNotification = { amountCents: number; kind: 'income' | 'expense'; merchant: string | null };

/**
 * Saca importe, tipo y comercio del texto de una notificación bancaria (CaixaBank, Cobee/Pluxee…).
 * Prioriza importes con símbolo de euro; sin ninguno, devuelve null antes que inventarse un número.
 */
export function parseNotificationText(text: string): ParsedNotification | null {
  const candidates = [...text.matchAll(AMOUNT_RE)].filter((m) => /€/.test(m[0]) || m[2]);
  const match = candidates[0];
  if (!match) return null;
  const amount = parseAmountCents(match[1]!);
  if (amount === null || amount === 0) return null;

  const kind: ParsedNotification['kind'] = INCOME_RE.test(text) && !/^[-−–]/.test(match[1]!.trim()) ? 'income' : 'expense';
  const after = text.slice((match.index ?? 0) + match[0].length);
  const merchant =
    /\b(?:en|a|de)\s+([^\n.,;]{2,60}?)(?:\s+(?:con|el|por|desde|mediante)\b|[.,;\n]|$)/i.exec(after)?.[1]?.trim() ??
    /\b(?:en)\s+([^\n.,;]{2,60}?)(?:\s+(?:por|de)\b|[.,;\n]|$)/i.exec(text.slice(0, match.index))?.[1]?.trim() ??
    null;
  return { amountCents: Math.abs(amount), kind, merchant: merchant ? cleanMerchant(merchant) : null };
}

/** Quita ruido típico del comercio (asteriscos, números de terminal, mayúsculas gritonas). */
export function cleanMerchant(m: string): string {
  const s = m
    .replace(/\*+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\b\d{4,}\b/g, '')
    .trim();
  if (s.length > 3 && s === s.toUpperCase()) return s.toLowerCase().replace(/(^|\s)\p{L}/gu, (c) => c.toUpperCase());
  return s;
}

/** «12,34 €» con formato español. */
export function formatEuros(cents: number, currency = 'EUR'): string {
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency }).format(cents / 100);
}
