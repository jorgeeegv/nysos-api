import { describe, expect, it } from 'vitest';
import { cleanMerchant, parseAmountCents, parseNotificationText } from './parse.js';

describe('parseAmountCents', () => {
  it.each([
    ['12,34 €', 1234],
    ['12,34 €', 1234],
    ['€12.34', 1234],
    ['1.234,56 €', 123456],
    ['1,234.56', 123456],
    ['1.234 €', 123400],
    ['-8,50 €', -850],
    ['−8,50 €', -850],
    ['€ -3.2', -320],
    ['(4,00 €)', -400],
    ['7', 700],
  ])('%s → %d', (input, cents) => expect(parseAmountCents(input)).toBe(cents));

  it('acepta números', () => expect(parseAmountCents(12.345)).toBe(1235));
  it('sin dígitos devuelve null', () => expect(parseAmountCents('€')).toBeNull());
});

describe('parseNotificationText', () => {
  it('compra con tarjeta', () =>
    expect(parseNotificationText('Compra de 23,45 € en MERCADONA con tu tarjeta ...1234')).toEqual({ amountCents: 2345, kind: 'expense', merchant: 'Mercadona' }));

  it('ingreso de nómina', () =>
    expect(parseNotificationText('Has recibido una transferencia de 1.850,00 € de ACME SL. Nómina diciembre')).toMatchObject({ amountCents: 185000, kind: 'income' }));

  it('pago con importe negativo es gasto aunque hable de devolución', () =>
    expect(parseNotificationText('Pago -12,00 € en Amazon. Consulta devoluciones en la app')).toMatchObject({ amountCents: 1200, kind: 'expense', merchant: 'Amazon' }));

  it('Cobee', () => expect(parseNotificationText('Has pagado 9,90 € en Restaurante Pepe')).toMatchObject({ amountCents: 990, kind: 'expense', merchant: 'Restaurante Pepe' }));

  it('sin importe en euros devuelve null', () => expect(parseNotificationText('Tu código de verificación es 123456')).toBeNull());
});

describe('cleanMerchant', () => {
  it('normaliza mayúsculas y ruido', () => expect(cleanMerchant('AMZN*MKTP  ES 12345678')).toBe('Amzn Mktp Es'));
});
