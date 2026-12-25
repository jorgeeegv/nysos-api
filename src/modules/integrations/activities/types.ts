/** Deportes que entiende Cultus. Cada reloj traduce los suyos a esta lista con su adaptador. */
export const SPORTS = ['strength', 'running', 'swimming', 'cycling', 'walking', 'hiking', 'rowing', 'elliptical', 'cardio', 'mobility', 'racket', 'team', 'other'] as const;
export type Sport = (typeof SPORTS)[number];

export type Json = Record<string, unknown>;

/** Métricas propias de cada deporte, en unidades del SI. null = el reloj no la da o no aplica a ese deporte. */
export interface SportMetrics {
  /** Tiempo en movimiento, sin pausas. */
  movingSeconds: number | null;
  /** Velocidad media: la app la enseña como min/km, min/100 m o km/h según el deporte. */
  avgSpeedMs: number | null;
  /** Pasos/min corriendo o andando, brazadas/min nadando, rpm en bici, paladas/min remando. */
  cadence: number | null;
  powerW: number | null;
  swolf: number | null;
  poolLengthM: number | null;
  sets: number | null;
  reps: number | null;
  /** Efecto aeróbico de Garmin, de 0 a 5. */
  trainingEffect: number | null;
}

export const NO_METRICS: SportMetrics = { movingSeconds: null, avgSpeedMs: null, cadence: null, powerW: null, swolf: null, poolLengthM: null, sets: null, reps: null, trainingEffect: null };

/** Fila de `activities` que necesita un adaptador para leer las métricas. */
export interface StoredActivity {
  type: string;
  durationS: number;
  distanceM: number | null;
  raw: unknown;
}

/**
 * Traduce las actividades de un reloj. Se aplica al leer, sobre el payload guardado: al mejorar un adaptador, las
 * actividades antiguas también cambian, sin migración. Para añadir una marca basta otro adaptador en `index.ts`.
 */
export interface ActivityAdapter {
  sportOf(type: string): Sport;
  /** Lector de métricas de cada deporte; los que no estén solo llevan las comunes. */
  metrics: Partial<Record<Sport, (raw: Json) => Partial<SportMetrics>>>;
  /** Métricas que valen para cualquier deporte. */
  common?: (raw: Json) => Partial<SportMetrics>;
}

export const positive = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
