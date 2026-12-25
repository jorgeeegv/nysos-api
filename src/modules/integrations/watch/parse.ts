/**
 * Lee las muestras de Salud de Apple que envía el Atajo, una por línea:
 *  - pasos: «2026-12-23T07:12:00+01:00 | 52»
 *  - sueño: «inicio | fin | fase» (la fase llega en el idioma del iPhone).
 * La hora local y el día salen de la propia fecha ISO, que lleva el desfase horario del iPhone.
 */
type Stage = 'deep' | 'rem' | 'light' | 'awake' | 'asleep';
interface Span {
  start: number;
  end: number;
  startLocal: string;
  endLocal: string;
  stage: Stage;
}

export interface NightSleep {
  sleepTimeSeconds: number;
  napTimeSeconds: number;
  deepSleepSeconds: number | null;
  lightSleepSeconds: number | null;
  remSleepSeconds: number | null;
  awakeSleepSeconds: number | null;
  sleepStartTimestampGMT: number;
  sleepEndTimestampGMT: number;
  sleepStartTimestampLocal: string;
  sleepEndTimestampLocal: string;
}
export interface WatchDay {
  steps: number | null;
  sleep: NightSleep | null;
}

const ISO = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})$/i;
/** Una noche se parte en dos si hay más de 2 h sin muestras (siesta aparte). */
const SESSION_GAP_MS = 2 * 3600_000;

function parseDate(text: string | undefined) {
  const m = ISO.exec(text ?? '');
  if (!m) return null;
  const at = Date.parse(m[1]! + m[2]!.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(at) ? null : { at, local: m[1]! };
}

/** «52», «52 pasos», «1.234» o «52,5». */
function parseCount(text: string | undefined): number | null {
  const m = /\d[\d.,]*/.exec(text ?? '');
  if (!m) return null;
  let s = m[0];
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) s = s.replace(/[.,]/g, '');
  else {
    // Con los dos separadores («1.234,5» o «1,234.5»), el último es el decimal.
    const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
    if (last >= 0) s = `${s.slice(0, last).replace(/[.,]/g, '')}.${s.slice(last + 1)}`;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export interface WatchWorkout {
  /** Nombre del deporte tal y como lo da Salud, en el idioma del iPhone. */
  type: string;
  startedAt: Date;
  durationS: number;
  distanceM: number | null;
  calories: number | null;
}

/** «5,2 km», «1.500 m», «3.1 mi» o un número suelto: hasta 100 se entiende como kilómetros; desde ahí, metros. */
function parseDistance(text: string | undefined): number | null {
  const m = /^([\d.,]+)\s*(km|mi|yd|m)?\b/i.exec(text ?? '');
  if (!m) return null;
  const unit = m[2]?.toLowerCase();
  // En metros el punto o la coma con tres cifras son millares; en km y millas, decimales («5,234 km»).
  const n = unit === 'km' || unit === 'mi' ? Number(m[1]!.replace(',', '.')) : parseCount(m[1]);
  if (n === null || !Number.isFinite(n) || n <= 0) return null;
  const metres = n * (unit ? { km: 1000, mi: 1609.344, yd: 0.9144, m: 1 }[unit]! : n < 100 ? 1000 : 1);
  return metres <= MAX_DISTANCE_M ? Math.round(metres) : null;
}

/** «312 kcal» o «1.305 kJ». */
function parseEnergy(text: string | undefined): number | null {
  const n = parseCount(text);
  if (n === null || n <= 0) return null;
  const kcal = Math.round(/kj/i.test(text!) ? n / 4.184 : n);
  return kcal <= MAX_KCAL ? kcal : null;
}

const MAX_WORKOUT_MS = 24 * 3600_000;
const MAX_DISTANCE_M = 1_000_000;
const MAX_KCAL = 20_000;

/** Entrenos: «inicio | fin | deporte | distancia | energía». Las dos últimas pueden faltar (fuerza, yoga…). */
export function parseWatchWorkouts(text: string | undefined): { workouts: WatchWorkout[]; skipped: number } {
  const workouts: WatchWorkout[] = [];
  let skipped = 0;
  for (const [a, b, type, distance, energy] of lines(text)) {
    const start = parseDate(a);
    const end = parseDate(b);
    if (!start || !end || !type || end.at <= start.at || end.at - start.at > MAX_WORKOUT_MS) {
      skipped++;
      continue;
    }
    workouts.push({ type: type.slice(0, 80), startedAt: new Date(start.at), durationS: Math.round((end.at - start.at) / 1000), distanceM: parseDistance(distance), calories: parseEnergy(energy) });
  }
  return { workouts, skipped };
}

/** null = «en la cama»: no es sueño. Una fase desconocida cuenta como sueño ligero. */
function parseStage(text: string): Stage | null {
  if (/cama|in ?bed/i.test(text)) return null;
  if (/despiert|awake/i.test(text)) return 'awake';
  if (/profund|deep/i.test(text)) return 'deep';
  if (/rem/i.test(text)) return 'rem';
  if (/core/i.test(text)) return 'light';
  if (/dormid|asleep|especific/i.test(text)) return 'asleep';
  return 'light';
}

const lines = (text: string | undefined) => [...new Set((text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean))].map((l) => l.split('|').map((p) => p.trim()));

/** Segundos cubiertos por los tramos, sin contar dos veces los que se solapan. */
function seconds(spans: Span[]): number {
  let total = 0;
  let until = -Infinity;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, s.end - Math.max(s.start, until));
    until = Math.max(until, s.end);
  }
  return Math.round(total / 1000);
}

function summarize(session: Span[]) {
  const of = (...stages: Stage[]) => session.filter((s) => stages.includes(s.stage));
  const staged = of('deep', 'rem', 'light').length > 0;
  return { asleep: seconds(staged ? of('deep', 'rem', 'light') : of('asleep')), staged, of };
}

export function parseWatchSamples(body: { steps?: string; sleep?: string }): { days: Map<string, WatchDay>; skipped: number } {
  const days = new Map<string, WatchDay>();
  const day = (key: string) => {
    if (!days.has(key)) days.set(key, { steps: null, sleep: null });
    return days.get(key)!;
  };
  let skipped = 0;

  for (const [start, value] of lines(body.steps)) {
    const at = parseDate(start);
    const n = parseCount(value);
    if (!at || n === null) {
      skipped++;
      continue;
    }
    const d = day(at.local.slice(0, 10));
    d.steps = (d.steps ?? 0) + n;
  }
  for (const d of days.values()) if (d.steps !== null) d.steps = Math.round(d.steps);

  const spans: Span[] = [];
  for (const [a, b, label] of lines(body.sleep)) {
    const start = parseDate(a);
    const end = parseDate(b);
    if (!start || !end || !label || end.at <= start.at) {
      skipped++;
      continue;
    }
    const stage = parseStage(label);
    if (stage) spans.push({ start: start.at, end: end.at, startLocal: start.local, endLocal: end.local, stage });
  }
  spans.sort((x, y) => x.start - y.start);
  const sessions: Span[][] = [];
  let until = -Infinity;
  for (const s of spans) {
    if (s.start - until > SESSION_GAP_MS) sessions.push([]);
    sessions.at(-1)!.push(s);
    until = Math.max(until, s.end);
  }

  // Cada noche se apunta en el día en que te despiertas; la sesión más larga es la noche y el resto, siestas.
  const byDay = new Map<string, Span[][]>();
  for (const session of sessions) {
    if (summarize(session).asleep === 0) continue;
    const last = session.reduce((x, y) => (y.end > x.end ? y : x));
    const key = last.endLocal.slice(0, 10);
    byDay.set(key, [...(byDay.get(key) ?? []), session]);
  }
  for (const [key, list] of byDay) {
    const [main, ...naps] = list.sort((x, y) => summarize(y).asleep - summarize(x).asleep);
    const { asleep, staged, of } = summarize(main!);
    const last = main!.reduce((x, y) => (y.end > x.end ? y : x));
    day(key).sleep = {
      sleepTimeSeconds: asleep,
      napTimeSeconds: naps.reduce((t, s) => t + summarize(s).asleep, 0),
      deepSleepSeconds: staged ? seconds(of('deep')) : null,
      lightSleepSeconds: staged ? seconds(of('light')) : null,
      remSleepSeconds: staged ? seconds(of('rem')) : null,
      awakeSleepSeconds: staged ? seconds(of('awake')) : null,
      sleepStartTimestampGMT: main![0]!.start,
      sleepEndTimestampGMT: last.end,
      sleepStartTimestampLocal: main![0]!.startLocal,
      sleepEndTimestampLocal: last.endLocal,
    };
  }
  return { days, skipped };
}
