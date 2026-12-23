/**
 * Defensive mappers from Garmin Connect DTOs to our columns. Field names follow Garmin Connect's
 * UserDailySummary / DailySleep / HrvSummary / SummarizedActivity DTOs. Every row also keeps the
 * raw payload (jsonb), so a renamed field never loses data and can be re-mapped later.
 */
type Json = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});

export function mapDailyHealth(summary: Json | null, sleep: Json | null, hrv: Json | null) {
  const s = summary ?? {};
  // La Personal API devuelve el DailySleepDTO plano; Garmin Connect web lo envuelve en { dailySleepDTO }.
  const sleepDto = sleep && typeof sleep.dailySleepDTO === 'object' && sleep.dailySleepDTO ? obj(sleep.dailySleepDTO) : obj(sleep);
  const sleepScores = obj(sleepDto.sleepScores);
  const hrvSummary = obj(hrv?.hrvSummary);
  return {
    steps: int(s.totalSteps),
    restingHr: int(s.restingHeartRate),
    sleepSeconds: int(sleepDto.sleepTimeSeconds) ?? int(s.sleepingSeconds),
    sleepScore: int(obj(sleepScores.overall).value),
    stressAvg: int(s.averageStressLevel),
    bodyBatteryHigh: int(s.bodyBatteryHighestValue),
    bodyBatteryLow: int(s.bodyBatteryLowestValue),
    respirationAvg: num(s.avgWakingRespirationValue),
    spo2Avg: num(s.averageSpo2),
    hrvLastNightAvg: int(hrvSummary.lastNightAvg),
    caloriesTotal: int(s.totalKilocalories),
    intensityMinutes: (int(s.moderateIntensityMinutes) ?? 0) + 2 * (int(s.vigorousIntensityMinutes) ?? 0) || null,
    raw: { summary, sleep, hrv },
  };
}

/** Garmin returns "YYYY-MM-DD HH:mm:ss" in GMT for startTimeGMT. */
function parseGmt(v: unknown): Date | null {
  if (typeof v !== 'string') return null;
  const d = new Date(v.replace(' ', 'T') + (v.endsWith('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function mapActivity(a: Json) {
  const id = a.activityId;
  const startedAt = parseGmt(a.startTimeGMT) ?? parseGmt(a.startTimeLocal);
  // El id acaba en una URL y en un nombre de fichero: solo cifras.
  if (!/^\d+$/.test(String(id)) || !startedAt) return null;
  return {
    externalId: String(id),
    type: String(obj(a.activityType).typeKey ?? 'unknown'),
    name: typeof a.activityName === 'string' ? a.activityName : null,
    startedAt,
    durationS: int(a.duration) ?? 0,
    distanceM: num(a.distance),
    avgHr: int(a.averageHR),
    maxHr: int(a.maxHR),
    elevationGainM: num(a.elevationGain),
    calories: int(a.calories),
    raw: a,
  };
}
