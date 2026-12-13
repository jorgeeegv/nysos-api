/**
 * Desglose de una noche a partir del payload bruto de Garmin guardado en daily_health.raw.
 *
 * Formas según el Swagger de la Garmin Connect Personal API:
 *  - raw.sleep  = DailySleepDTO plano (GET /sleep-service/sleep/dailySleep). Garmin Connect "web" lo envuelve en
 *    { dailySleepDTO }: se aceptan las dos formas.
 *  - raw.hrv    = HrvChartDTO (hrvSummary + hrvReadings).
 *  - raw.summary = UserDailySummaryDto (Body Battery durante el sueño, FC en reposo).
 * Todo es opcional: depende del reloj (REM, SpO2, HRV) y de si Garmin ya ha puntuado la noche.
 */
type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => Boolean(x) && typeof x === 'object' && !Array.isArray(x)) : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n);
};
const round1 = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.round(n * 10) / 10;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** El DailySleepDTO, venga plano o envuelto. */
export function sleepDto(sleep: unknown): Json {
  const s = obj(sleep);
  return s.dailySleepDTO && typeof s.dailySleepDTO === 'object' ? obj(s.dailySleepDTO) : s;
}

/** Garmin mezcla epoch ms y ISO 8601 sin zona ("2022-08-10T09:47:59.031"): se interpreta como UTC tal cual. */
export function parseTs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string' || !v) return null;
  if (/^\d+$/.test(v)) return Number(v);
  const t = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`);
  return Number.isNaN(t) ? null : t;
}

/** "HH:mm" de una marca local (hora de pared codificada como UTC). */
export const clock = (v: unknown) => {
  const t = parseTs(v);
  return t === null ? null : new Date(t).toISOString().slice(11, 16);
};

/** Minutos desde medianoche (pueden ser negativos: antes de medianoche) → "HH:mm". */
const minsClock = (v: unknown) => {
  const n = int(v);
  if (n === null) return null;
  const m = ((n % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

export const FACTORS = ['totalDuration', 'stress', 'awakeCount', 'restlessness', 'remPercentage', 'lightPercentage', 'deepPercentage'] as const;

export function mapSleepDetail(day: string, raw: unknown, restingHrColumn: number | null) {
  const r = obj(raw);
  const dto = sleepDto(r.sleep);
  const summary = obj(r.summary);
  const scores = obj(dto.sleepScores);
  const hrvChart = obj(r.hrv);
  const hrv = obj(hrvChart.hrvSummary);
  const baseline = obj(hrv.baseline);
  const need = obj(dto.sleepNeed);
  const align = obj(dto.sleepAlignment);

  const item = (k: string) => {
    const f = obj(scores[k]);
    return {
      value: int(f.value),
      qualifier: str(f.qualifierKey),
      optimalStart: num(f.optimalStart),
      optimalEnd: num(f.optimalEnd),
      idealStartSeconds: int(f.idealStartInSeconds),
      idealEndSeconds: int(f.idealEndInSeconds),
    };
  };

  const startGmt = parseTs(dto.sleepStartTimestampGMT);
  const endGmt = parseTs(dto.sleepEndTimestampGMT);

  // Lecturas de HRV de la noche (cada 5 min), como [minuto desde el inicio del sueño, ms].
  const hrvStart = startGmt ?? parseTs(hrvChart.sleepStartTimestampGMT);
  const hrvSeries: [number, number][] =
    hrvStart === null
      ? []
      : arr(hrvChart.hrvReadings)
          .map((x) => [parseTs(x.readingTimeGMT), num(x.hrvValue)] as const)
          .filter((p): p is readonly [number, number] => p[0] !== null && p[1] !== null && p[1] > 0)
          .map(([t, v]): [number, number] => [Math.round((t - hrvStart) / 60_000), v])
          .sort((a, b) => a[0] - b[0]);

  const overall = item('overall');
  const needMin = int(need.actual) ?? int(need.baseline);

  return {
    day,
    score: overall.value,
    qualifier: overall.qualifier,
    /** Claves de Garmin (p. ej. POSITIVE_LONG_AND_DEEP); la app traduce las que conoce. */
    feedback: str(dto.sleepScoreFeedback),
    insight: str(dto.sleepScoreInsight),
    durationSeconds: int(dto.sleepTimeSeconds) ?? int(summary.sleepingSeconds),
    needSeconds: needMin === null ? null : needMin * 60,
    napSeconds: int(dto.napTimeSeconds) || null,
    start: clock(dto.sleepStartTimestampLocal),
    end: clock(dto.sleepEndTimestampLocal),
    windowMinutes: startGmt !== null && endGmt !== null && endGmt > startGmt ? Math.round((endGmt - startGmt) / 60_000) : null,
    optimalWindow: minsClock(align.optimalSleepWindowStartMins) && minsClock(align.optimalSleepWindowEndMins) ? { start: minsClock(align.optimalSleepWindowStartMins)!, end: minsClock(align.optimalSleepWindowEndMins)! } : null,
    recommendedBedtime: minsClock(need.recommendedBedtimeStartMins) && minsClock(need.recommendedBedtimeEndMins) ? { start: minsClock(need.recommendedBedtimeStartMins)!, end: minsClock(need.recommendedBedtimeEndMins)! } : null,
    phases: {
      deep: int(dto.deepSleepSeconds),
      light: int(dto.lightSleepSeconds),
      rem: int(dto.remSleepSeconds),
      awake: int(dto.awakeSleepSeconds),
      unmeasurable: int(dto.unmeasurableSleepSeconds) || null,
      remCapable: typeof dto.deviceRemCapable === 'boolean' ? dto.deviceRemCapable : null,
    },
    /** Rango ideal de cada fase (Garmin): % del sueño y segundos. */
    ideal: {
      deep: item('deepPercentage'),
      light: item('lightPercentage'),
      rem: item('remPercentage'),
    },
    factors: FACTORS.map((key) => ({ key, ...item(key) })).filter((f) => f.qualifier !== null || f.value !== null),
    awakeCount: int(dto.awakeCount),
    heartRate: { avg: int(dto.avgHeartRate), resting: int(summary.restingHeartRate) ?? restingHrColumn, resting7d: int(summary.lastSevenDaysAvgRestingHeartRate) },
    hrv: {
      avg: int(hrv.lastNightAvg),
      high5m: int(hrv.lastNight5MinHigh),
      weeklyAvg: int(hrv.weeklyAvg),
      status: str(hrv.status),
      baselineLow: int(baseline.balancedLow),
      baselineHigh: int(baseline.balancedUpper),
      series: hrvSeries,
    },
    respiration: { avg: round1(dto.averageRespirationValue), min: round1(dto.lowestRespirationValue), max: round1(dto.highestRespirationValue) },
    spo2: { avg: round1(dto.averageSpO2Value), min: int(dto.lowestSpO2Value), max: int(dto.highestSpO2Value), eventsBelow: int(dto.numberOfEventsBelowThreshold) },
    breathingDisruption: str(dto.breathingDisruptionSeverity),
    stress: { avg: round1(dto.avgSleepStress) },
    bodyBattery: { charged: int(summary.bodyBatteryDuringSleep), atWake: int(summary.bodyBatteryAtWakeTime) },
  };
}
