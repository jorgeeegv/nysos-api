import { describe, expect, it } from 'vitest';
import { mapActivity, mapDailyHealth } from './mappers.js';

describe('Garmin mappers', () => {
  it('maps a daily summary, sleep and HRV', () => {
    const r = mapDailyHealth(
      { totalSteps: 10234, restingHeartRate: 48, averageStressLevel: 27, bodyBatteryHighestValue: 92, bodyBatteryLowestValue: 18, moderateIntensityMinutes: 20, vigorousIntensityMinutes: 15 },
      { dailySleepDTO: { sleepTimeSeconds: 27000, sleepScores: { overall: { value: 81 } } } },
      { hrvSummary: { lastNightAvg: 62 } },
    );
    expect(r).toMatchObject({ steps: 10234, restingHr: 48, sleepSeconds: 27000, sleepScore: 81, hrvLastNightAvg: 62, intensityMinutes: 50 });
  });

  it('maps the flat DailySleepDTO of the Personal API', () => {
    const r = mapDailyHealth({ sleepingSeconds: 1 }, { sleepTimeSeconds: 26_000, sleepScores: { overall: { value: 77 } } }, null);
    expect(r).toMatchObject({ sleepSeconds: 26_000, sleepScore: 77 });
  });

  it('tolerates missing payloads', () => {
    const r = mapDailyHealth(null, null, null);
    expect(r.steps).toBeNull();
    expect(r.intensityMinutes).toBeNull();
  });

  it('maps an activity with GMT start time', () => {
    const a = mapActivity({ activityId: 123, activityName: 'Rodaje', activityType: { typeKey: 'running' }, startTimeGMT: '2026-12-09 07:30:00', duration: 3600.4, distance: 10000, averageHR: 145 });
    expect(a).toMatchObject({ externalId: '123', type: 'running', durationS: 3600, avgHr: 145 });
    expect(a?.startedAt.toISOString()).toBe('2026-12-09T07:30:00.000Z');
  });

  it('skips activities without id or start time', () => {
    expect(mapActivity({ activityName: 'x' })).toBeNull();
  });
});
