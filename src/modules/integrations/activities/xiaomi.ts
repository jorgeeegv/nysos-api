import type { ActivityAdapter, Sport } from './types.js';

/**
 * Xiaomi: Mi Fitness escribe el entreno en Salud de Apple y el Atajo manda el nombre del deporte, en el idioma del
 * iPhone («Natación», «Traditional Strength Training», «traditionalStrengthTraining»…).
 */
const FAMILIES: [RegExp, Sport][] = [
  [/triat|triath|multi/, 'other'],
  [/strength|fuerza|pesas|\bcore\b|musculacion/, 'strength'],
  [/swim|natacion|nadar/, 'swimming'],
  [/run|corr|carrera/, 'running'],
  [/cycl|cicl|\bbici|bike|biking/, 'cycling'],
  [/hik|senderis/, 'hiking'],
  [/walk|camina|andar/, 'walking'],
  [/rowing|\bremo\b/, 'rowing'],
  [/ellip|elipt|stair|escalera/, 'elliptical'],
  [/hiit|interval|intensidad|cardio|jump ?rope|comba/, 'cardio'],
  [/yoga|pilates|flexib|stretch|estiramiento/, 'mobility'],
  // «Paddle Sports» es piragua o paddle surf: no es pádel.
  [/tennis|tenis|padel|pickleball|squash|badminton|racquet|raqueta/, 'racket'],
  [/soccer|futbol|football|basket|baloncesto|volley|voley|handball|balonmano|rugby|hockey|baseball|beisbol/, 'team'],
];

const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

/** Salud solo da tiempo, distancia y calorías por el Atajo: la velocidad se calcula y no hay métricas por deporte. */
export const xiaomiAdapter: ActivityAdapter = {
  sportOf: (type) => FAMILIES.find(([re]) => re.test(plain(type)))?.[1] ?? 'other',
  metrics: {},
};
