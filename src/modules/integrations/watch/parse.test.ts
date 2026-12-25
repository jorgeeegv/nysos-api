import { describe, expect, it } from 'vitest';
import { parseWatchSamples, parseWatchWorkouts } from './parse.js';

describe('muestras de Salud de Apple', () => {
  it('suma los pasos por día local y no cuenta dos veces una línea repetida', () => {
    const { days, skipped } = parseWatchSamples({
      steps: ['2026-12-22T23:50:00+01:00 | 100', '2026-12-23T00:10:00+01:00 | 1.234', '2026-12-23T08:00:00+0100 | 52 pasos', '2026-12-23T08:00:00+0100 | 52 pasos', 'ayer | 10'].join('\n'),
    });
    expect(days.get('2026-12-22')?.steps).toBe(100);
    expect(days.get('2026-12-23')?.steps).toBe(1286);
    expect(skipped).toBe(1);
  });

  it('apunta la noche en el día en que te despiertas, con fases en español y la siesta aparte', () => {
    const { days } = parseWatchSamples({
      sleep: [
        '2026-12-22T23:00:00+01:00 | 2026-12-23T07:00:00+01:00 | En la cama',
        '2026-12-22T23:30:00+01:00 | 2026-12-23T01:30:00+01:00 | Principal',
        '2026-12-23T01:30:00+01:00 | 2026-12-23T02:30:00+01:00 | Profundo',
        '2026-12-23T02:30:00+01:00 | 2026-12-23T02:40:00+01:00 | Despierto',
        '2026-12-23T02:40:00+01:00 | 2026-12-23T04:10:00+01:00 | REM',
        '2026-12-23T16:00:00+01:00 | 2026-12-23T16:30:00+01:00 | Principal',
      ].join('\n'),
    });
    expect([...days.keys()]).toEqual(['2026-12-23']);
    expect(days.get('2026-12-23')?.sleep).toMatchObject({
      sleepTimeSeconds: 4.5 * 3600,
      lightSleepSeconds: 7200,
      deepSleepSeconds: 3600,
      remSleepSeconds: 5400,
      awakeSleepSeconds: 600,
      napTimeSeconds: 1800,
      sleepStartTimestampLocal: '2026-12-22T23:30:00',
      sleepEndTimestampLocal: '2026-12-23T04:10:00',
    });
  });

  it('sin fases usa el total dormido y no duplica tramos solapados', () => {
    const { days } = parseWatchSamples({
      sleep: '2026-12-23T00:00:00Z | 2026-12-23T06:00:00Z | Asleep\n2026-12-23T05:00:00Z | 2026-12-23T07:00:00Z | Asleep',
    });
    expect(days.get('2026-12-23')?.sleep).toMatchObject({ sleepTimeSeconds: 7 * 3600, deepSleepSeconds: null });
  });
});

describe('entrenos de Salud de Apple', () => {
  const at = '2026-12-23T07:00:00+01:00 | 2026-12-23T07:45:00+01:00';
  const one = (rest: string) => parseWatchWorkouts(`${at} | ${rest}`).workouts[0];

  it('lee deporte, duración, distancia y energía', () => {
    expect(one('Correr | 8,25 km | 512 kcal')).toEqual({ type: 'Correr', startedAt: new Date('2026-12-23T06:00:00Z'), durationS: 2700, distanceM: 8250, calories: 512 });
  });

  it.each([
    ['5,234 km', 5234],
    ['1.500 m', 1500],
    ['1.234,5 m', 1235],
    ['1,234.5 m', 1235],
    ['3.1 mi', 4989],
    ['100 yd', 91],
    ['5.2', 5200],
    ['1500', 1500],
    ['', null],
    ['0 km', null],
    ['—', null],
  ])('distancia «%s» → %s', (text, metres) => expect(one(`Correr | ${text}`)?.distanceM).toBe(metres));

  it('pasa los kJ a kcal y admite entrenos sin distancia ni energía', () => {
    expect(one('Correr | | 1.255 kJ')?.calories).toBe(300);
    expect(one('Entrenamiento de fuerza')).toMatchObject({ distanceM: null, calories: null });
  });

  it('descarta lo que no se entiende y no repite líneas', () => {
    const { workouts, skipped } = parseWatchWorkouts([`${at} | Remo`, `${at} | Remo`, 'ayer | hoy | Remo', `${at} |`, '2026-12-23T08:00:00Z | 2026-12-23T07:00:00Z | Remo'].join('\n'));
    expect(workouts).toHaveLength(1);
    expect(skipped).toBe(3);
  });
});
