import { positive, type ActivityAdapter, type Json, type Sport } from './types.js';

/** Garmin añade claves nuevas a menudo (trail_running, virtual_ride…): se reconoce la familia y no una lista cerrada. */
const FAMILIES: [RegExp, Sport][] = [
  [/motor|multi_?sport|triathlon|duathlon|swimrun/, 'other'],
  [/strength/, 'strength'],
  [/swim/, 'swimming'],
  [/run/, 'running'],
  [/cycl|bik|bmx|virtual_ride/, 'cycling'],
  [/hik|rucking|mountaineering/, 'hiking'],
  [/walk/, 'walking'],
  [/rowing/, 'rowing'],
  [/elliptical|stair/, 'elliptical'],
  [/hiit|cardio|jump_rope/, 'cardio'],
  [/yoga|pilates|mobility|stretch/, 'mobility'],
  [/tennis|padel|pickleball|squash|badminton|racquet|racket/, 'racket'],
  [/soccer|football|basketball|volleyball|handball|rugby|hockey|baseball|softball|cricket/, 'team'],
];

const oneDecimal = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
const round = (n: number | null) => (n === null ? null : Math.round(n));

/** Garmin da la piscina en la unidad de `unitOfPoolLength` por su factor (25 m llega como 2500 con factor 100). */
function poolLengthM(raw: Json): number | null {
  const length = positive(raw.poolLength);
  if (length === null) return null;
  const unit = (raw.unitOfPoolLength ?? {}) as Json;
  const value = length / (positive(unit.factor) ?? 100);
  return oneDecimal(unit.unitKey === 'yard' ? value * 0.9144 : value);
}

const onFoot = (raw: Json) => ({ cadence: round(positive(raw.averageRunningCadenceInStepsPerMinute)), powerW: round(positive(raw.avgPower)) });

/** Garmin: resumen de actividad de la Personal API (SummarizedActivity), guardado entero en `raw`. */
export const garminAdapter: ActivityAdapter = {
  sportOf: (type) => FAMILIES.find(([re]) => re.test(type.toLowerCase()))?.[1] ?? 'other',
  common: (raw) => ({ movingSeconds: round(positive(raw.movingDuration)), trainingEffect: oneDecimal(positive(raw.aerobicTrainingEffect)) }),
  metrics: {
    // Garmin cuenta los descansos en totalSets; activeSets son las series de verdad.
    strength: (raw) => ({ sets: round(positive(raw.activeSets) ?? positive(raw.totalSets)), reps: round(positive(raw.totalReps)) }),
    running: onFoot,
    walking: onFoot,
    hiking: onFoot,
    swimming: (raw) => ({ cadence: round(positive(raw.averageSwimCadenceInStrokesPerMinute)), swolf: round(positive(raw.averageSwolf)), poolLengthM: poolLengthM(raw) }),
    cycling: (raw) => ({ cadence: round(positive(raw.averageBikingCadenceInRevPerMinute)), powerW: round(positive(raw.avgPower)) }),
    rowing: (raw) => ({ powerW: round(positive(raw.avgPower)) }),
  },
};
