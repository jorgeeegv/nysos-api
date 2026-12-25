import { describe, expect, it } from 'vitest';
import { describeActivity, sportOf } from './index.js';

const act = (type: string, raw: object = {}, distanceM: number | null = null, durationS = 1800) => ({ type, durationS, distanceM, raw });

describe('adaptador de Garmin', () => {
  it.each([
    ['running', 'running'],
    ['treadmill_running', 'running'],
    ['trail_running', 'running'],
    ['lap_swimming', 'swimming'],
    ['open_water_swimming', 'swimming'],
    ['strength_training', 'strength'],
    ['indoor_cycling', 'cycling'],
    ['mountain_biking', 'cycling'],
    ['e_bike_fitness', 'cycling'],
    ['hiking', 'hiking'],
    ['casual_walking', 'walking'],
    ['indoor_rowing', 'rowing'],
    ['stair_climbing', 'elliptical'],
    ['indoor_cardio', 'cardio'],
    ['yoga', 'mobility'],
    ['padel', 'racket'],
    ['stand_up_paddleboarding', 'other'],
    ['motorcycling', 'other'],
    ['multi_sport', 'other'],
    ['algo_nuevo', 'other'],
  ])('%s → %s', (type, sport) => expect(sportOf('garmin', type)).toBe(sport));

  it('correr: ritmo sobre el tiempo en movimiento, cadencia y potencia', () => {
    const r = describeActivity('garmin', act('running', { movingDuration: 1500, averageRunningCadenceInStepsPerMinute: 171.6, avgPower: 310, aerobicTrainingEffect: 3.24 }, 5000));
    expect(r).toMatchObject({ sport: 'running', distanceM: 5000, metrics: { movingSeconds: 1500, avgSpeedMs: 3.333, cadence: 172, powerW: 310, trainingEffect: 3.2, swolf: null } });
  });

  it('natación: SWOLF, brazadas y piscina en metros, también en yardas', () => {
    const metres = { averageSwolf: 41.7, averageSwimCadenceInStrokesPerMinute: 27, poolLength: 2500, unitOfPoolLength: { unitKey: 'meter', factor: 100 } };
    expect(describeActivity('garmin', act('lap_swimming', metres, 1000)).metrics).toMatchObject({ swolf: 42, cadence: 27, poolLengthM: 25 });
    expect(describeActivity('garmin', act('lap_swimming', { poolLength: 2500, unitOfPoolLength: { unitKey: 'yard', factor: 100 } })).metrics.poolLengthM).toBe(22.9);
  });

  it('fuerza: series sin descansos, sin distancia ni velocidad', () => {
    const r = describeActivity('garmin', act('strength_training', { activeSets: 18, totalSets: 35, totalReps: 160 }, 12));
    expect(r).toMatchObject({ sport: 'strength', distanceM: null, metrics: { sets: 18, reps: 160, avgSpeedMs: null } });
  });

  it('bici: cadencia y potencia', () => {
    expect(describeActivity('garmin', act('road_biking', { averageBikingCadenceInRevPerMinute: 88, avgPower: 190 }, 30000, 3600)).metrics).toMatchObject({ cadence: 88, powerW: 190, avgSpeedMs: 8.333 });
  });

  it('aguanta un payload vacío', () => expect(describeActivity('garmin', { ...act('running'), raw: null }).metrics.cadence).toBeNull());
});

describe('adaptador de Xiaomi', () => {
  it.each([
    ['Correr', 'running'],
    ['Carrera', 'running'],
    ['Running', 'running'],
    ['Natación', 'swimming'],
    ['Entrenamiento de fuerza tradicional', 'strength'],
    ['traditionalStrengthTraining', 'strength'],
    ['Core Training', 'strength'],
    ['Ciclismo', 'cycling'],
    ['Caminar', 'walking'],
    ['Senderismo', 'hiking'],
    ['Remo', 'rowing'],
    ['Elíptica', 'elliptical'],
    ['Entrenamiento por intervalos de alta intensidad', 'cardio'],
    ['Pilates', 'mobility'],
    ['Tenis', 'racket'],
    ['Paddle Sports', 'other'],
    ['Fútbol', 'team'],
    ['Baile', 'other'],
  ])('%s → %s', (type, sport) => expect(sportOf('xiaomi', type)).toBe(sport));

  it('calcula la velocidad con distancia y duración', () => {
    expect(describeActivity('xiaomi', act('Natación', {}, 1500, 2000))).toMatchObject({ sport: 'swimming', distanceM: 1500, metrics: { avgSpeedMs: 0.75, swolf: null } });
  });
});
