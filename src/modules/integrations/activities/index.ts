import { garminAdapter } from './garmin.js';
import { NO_METRICS, positive, type ActivityAdapter, type Json, type Sport, type SportMetrics, type StoredActivity } from './types.js';
import { xiaomiAdapter } from './xiaomi.js';

export { SPORTS, type Sport, type SportMetrics } from './types.js';

export const ADAPTERS = { garmin: garminAdapter, xiaomi: xiaomiAdapter } as const satisfies Record<string, ActivityAdapter>;
export type ActivitySource = keyof typeof ADAPTERS;
export const ACTIVITY_SOURCES = Object.keys(ADAPTERS) as [ActivitySource, ...ActivitySource[]];

/** Deportes en los que la velocidad media dice algo; en fuerza o yoga la distancia del reloj es ruido. */
const WITH_DISTANCE: ReadonlySet<Sport> = new Set<Sport>(['running', 'swimming', 'cycling', 'walking', 'hiking', 'rowing', 'elliptical', 'other']);

export const sportOf = (source: ActivitySource, type: string): Sport => ADAPTERS[source].sportOf(type);

/** Deporte, distancia y métricas de una actividad guardada, venga del reloj que venga. */
export function describeActivity(source: ActivitySource, a: StoredActivity): { sport: Sport; distanceM: number | null; metrics: SportMetrics } {
  const adapter: ActivityAdapter = ADAPTERS[source];
  const raw = (a.raw && typeof a.raw === 'object' ? a.raw : {}) as Json;
  const sport = adapter.sportOf(a.type);
  const metrics: SportMetrics = { ...NO_METRICS, ...adapter.common?.(raw), ...adapter.metrics[sport]?.(raw) };
  const distanceM = WITH_DISTANCE.has(sport) ? positive(a.distanceM) : null;
  const seconds = metrics.movingSeconds ?? positive(a.durationS);
  return { sport, distanceM, metrics: { ...metrics, avgSpeedMs: distanceM && seconds ? Math.round((distanceM / seconds) * 1000) / 1000 : null } };
}
