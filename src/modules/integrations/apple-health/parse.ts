/**
 * Lectura de lo que envía el Atajo de iOS. Atajos no agrega ni da formato con fiabilidad: cada campo llega como una
 * lista en texto (un valor por línea) con el formato numérico y el idioma del iPhone, así que el cálculo se hace aquí.
 */
export type HealthPayload = Partial<
  Record<'steps' | 'stepsDates' | 'sleepStages' | 'sleepStarts' | 'sleepEnds' | 'weight' | 'weightDates' | 'restingHr' | 'restingHrDates', string | number>
>;
export type DayMetrics = { day: string; steps?: number; sleepSeconds?: number; weightKg?: number; restingHr?: number };

/** El payload no se entiende: el mensaje llega al usuario en el resultado del Atajo. */
export class HealthPayloadError extends Error {}

const RANGES = { steps: [0, 200_000], weightKg: [20, 400], restingHr: [20, 220] } as const;
type NumericMetric = keyof typeof RANGES;

/** Dos tramos de sueño separados por más que esto son sesiones distintas (noche y siesta). */
const SESSION_GAP_MS = 3 * 3600_000;
const MAX_SESSION_MS = 24 * 3600_000;

const lines = (v: string | number | undefined) =>
  String(v ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

/** «8.432», «8,432.5», «72,4 kg»… En pasos, un único grupo de tres cifras tras el separador son millares. */
export function parseNumber(raw: string, metric: NumericMetric): number | null {
  const m = raw.replace(/[\s\u00a0\u202f]/g, '').match(/^\d[\d.,]*/);
  if (!m) return null;
  let s = m[0];
  const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
  const mixed = s.includes('.') && s.includes(',');
  if (metric === 'steps' && !mixed && /^\d{1,3}([.,]\d{3})+$/.test(s)) s = s.replace(/[.,]/g, '');
  else if (last >= 0) s = `${s.slice(0, last).replace(/[.,]/g, '')}.${s.slice(last + 1)}`;
  const n = Number(s);
  const [min, max] = RANGES[metric];
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/;

/** Fecha ISO 8601 con el desfase del iPhone: el día es el del calendario del usuario, no el de UTC. */
function parseDate(raw: string, field: string, needsTime: boolean) {
  const m = DATE.exec(raw);
  const ms = Date.parse(raw);
  if (!m || Number.isNaN(ms) || (needsTime && !m[1])) {
    throw new HealthPayloadError(`«${field}»: la fecha «${raw.slice(0, 40)}» no está en ISO 8601${needsTime ? ' con hora' : ''}. En Atajos, toca la variable y elige Formato de fecha → ISO 8601${needsTime ? ' e Incluir hora' : ''}.`);
  }
  return { day: raw.slice(0, 10), ms };
}

function pair(a: string[], b: string[], names: [string, string]) {
  if (a.length !== b.length) throw new HealthPayloadError(`«${names[0]}» trae ${a.length} valores y «${names[1]}» ${b.length}: los dos tienen que salir de la misma acción «Buscar muestras de salud».`);
}

function numeric(values: string[], dates: string[], metric: NumericMetric, names: [string, string]) {
  pair(values, dates, names);
  return values.flatMap((raw, i) => {
    const value = parseNumber(raw, metric);
    return value === null ? [] : [{ value, ...parseDate(dates[i]!, names[1], false) }];
  });
}

/** Etiquetas que no son sueño: HealthKit solo tiene «en la cama», «despierto» y las fases, que sí cuentan. */
const NOT_ASLEEP = /awake|despiert|in ?bed|en (la )?cama/i;

/**
 * Segundos dormidos por día de despertar. Une los tramos que se pisan (reloj e iPhone registran la misma noche) y,
 * si hay varias sesiones en un día, se queda con la más larga para no sumar siestas a la noche.
 */
export function sleepByDay(stages: string[], starts: string[], ends: string[]): Map<string, number> {
  pair(stages, starts, ['sleepStages', 'sleepStarts']);
  pair(stages, ends, ['sleepStages', 'sleepEnds']);
  const spans = stages
    .flatMap((stage, i) => {
      if (NOT_ASLEEP.test(stage)) return [];
      const start = parseDate(starts[i]!, 'sleepStarts', true);
      const end = parseDate(ends[i]!, 'sleepEnds', true);
      return end.ms > start.ms && end.ms - start.ms <= MAX_SESSION_MS ? [{ start: start.ms, end: end.ms, day: end.day }] : [];
    })
    .sort((a, b) => a.start - b.start);

  const sessions: { end: number; day: string; asleep: number }[] = [];
  for (const s of spans) {
    const cur = sessions.at(-1);
    if (!cur || s.start - cur.end > SESSION_GAP_MS) sessions.push({ end: s.end, day: s.day, asleep: s.end - s.start });
    else if (s.end > cur.end) {
      cur.asleep += s.end - Math.max(s.start, cur.end);
      cur.end = s.end;
      cur.day = s.day;
    }
  }
  const out = new Map<string, number>();
  for (const s of sessions) out.set(s.day, Math.max(out.get(s.day) ?? 0, Math.round(s.asleep / 1000)));
  return out;
}

export function parseHealthPayload(p: HealthPayload): DayMetrics[] {
  const days = new Map<string, DayMetrics>();
  const at = (day: string) => {
    const d = days.get(day) ?? { day };
    days.set(day, d);
    return d;
  };

  // Agrupado por día llega una muestra por fecha; si el Atajo no agrupa, se suman las del mismo día.
  for (const s of numeric(lines(p.steps), lines(p.stepsDates), 'steps', ['steps', 'stepsDates'])) {
    const d = at(s.day);
    d.steps = (d.steps ?? 0) + s.value;
  }
  for (const d of days.values()) d.steps = Math.round(d.steps!);

  for (const [day, seconds] of sleepByDay(lines(p.sleepStages), lines(p.sleepStarts), lines(p.sleepEnds))) at(day).sleepSeconds = seconds;

  // De peso y pulso vale la última medición del día.
  const byTime = <T extends { ms: number }>(xs: T[]) => xs.sort((a, b) => a.ms - b.ms);
  for (const s of byTime(numeric(lines(p.weight), lines(p.weightDates), 'weightKg', ['weight', 'weightDates']))) at(s.day).weightKg = Math.round(s.value * 100) / 100;
  for (const s of byTime(numeric(lines(p.restingHr), lines(p.restingHrDates), 'restingHr', ['restingHr', 'restingHrDates']))) at(s.day).restingHr = Math.round(s.value);

  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}
