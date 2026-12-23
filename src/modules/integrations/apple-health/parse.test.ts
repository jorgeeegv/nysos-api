import { describe, expect, it } from 'vitest';
import { HealthPayloadError, parseHealthPayload, parseNumber, sleepByDay } from './parse.js';

describe('parseNumber', () => {
  it.each([
    ['8432', 'steps', 8432],
    ['8.432', 'steps', 8432],
    ['12,345', 'steps', 12345],
    ['8,432.6', 'steps', 8432.6],
    ['8432.5341', 'steps', 8432.5341],
    ['72,4 kg', 'weightKg', 72.4],
    ['72.543', 'weightKg', 72.543],
    ['54 lpm', 'restingHr', 54],
  ] as const)('%s (%s) → %d', (raw, metric, n) => expect(parseNumber(raw, metric)).toBe(n));
  it('descarta lo ilegible y lo imposible', () => {
    expect(parseNumber('sin datos', 'steps')).toBeNull();
    expect(parseNumber('7', 'weightKg')).toBeNull();
  });
});

describe('sleepByDay', () => {
  const at = (h: string) => `2026-12-${h}:00+01:00`;
  it('no cuenta estar en la cama ni despierto, en español o inglés', () => {
    const r = sleepByDay(['En la cama', 'Principal', 'Despierto', 'REM', 'Awake'], [at('21T23:00'), at('21T23:30'), at('22T02:00'), at('22T02:30'), at('22T06:00')], [at('22T07:00'), at('22T02:00'), at('22T02:30'), at('22T06:00'), at('22T07:00')]);
    expect([...r]).toEqual([['2026-12-22', 6 * 3600]]);
  });
  it('une los tramos que se pisan entre reloj e iPhone', () => {
    const r = sleepByDay(['Asleep', 'Core'], [at('22T00:00'), at('22T01:00')], [at('22T06:00'), at('22T07:00')]);
    expect(r.get('2026-12-22')).toBe(7 * 3600);
  });
  it('la siesta no se suma a la noche', () => {
    const r = sleepByDay(['Core', 'Core'], [at('22T00:00'), at('22T16:00')], [at('22T07:00'), at('22T17:00')]);
    expect([...r]).toEqual([['2026-12-22', 7 * 3600]]);
  });
});

describe('parseHealthPayload', () => {
  it('junta las métricas por día del iPhone y se queda con el último peso', () => {
    expect(
      parseHealthPayload({
        steps: '8.432\n1200',
        stepsDates: '2026-12-22T00:00:00+01:00\n2026-12-23T00:00:00+01:00',
        weight: '72,9\n72,4',
        weightDates: '2026-12-23T21:00:00+01:00\n2026-12-23T08:00:00+01:00',
        restingHr: '',
        restingHrDates: '',
      }),
    ).toEqual([
      { day: '2026-12-22', steps: 8432 },
      { day: '2026-12-23', steps: 1200, weightKg: 72.9 },
    ]);
  });
  it('explica qué corregir en el Atajo', () => {
    expect(() => parseHealthPayload({ steps: '1\n2', stepsDates: '2026-12-22' })).toThrow(/misma acción/);
    expect(() => parseHealthPayload({ steps: '1', stepsDates: '22 dic 2026' })).toThrow(HealthPayloadError);
    expect(() => parseHealthPayload({ sleepStages: 'REM', sleepStarts: '2026-12-22', sleepEnds: '2026-12-22' })).toThrow(/con hora/);
  });
});
