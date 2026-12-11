/** Pure scheduling logic for supplement reminders (no I/O, unit tested). */

/** A reminder is still sent this many minutes late (worker down, deploy…); later it waits for tomorrow. */
export const LATE_WINDOW_MIN = 90;

export type ReminderLike = {
  supplementId: string;
  name: string;
  emoji: string;
  dose: string;
  time: string;
  timeZone: string;
  enabled: boolean;
  lastSentOn: string | null;
  takenOn: string | null;
};

/** Local day (YYYY-MM-DD) and minute of the day of `now` in `timeZone`. */
export function localClock(now: Date, timeZone: string): { day: string; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const toMinute = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Local day on which the reminder is due at `now`, or null if it must not be sent now. */
export function dueDay(r: ReminderLike, now: Date): string | null {
  if (!r.enabled || !TIME_RE.test(r.time)) return null;
  const { day, minute } = localClock(now, r.timeZone);
  const late = minute - toMinute(r.time);
  if (late < 0 || late > LATE_WINDOW_MIN) return null;
  if (r.lastSentOn === day || r.takenOn === day) return null;
  return day;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Declarative Web Push message (WebKit, iOS/iPadOS 18.4+): Safari shows it without running the service worker
 * and opens `navigate` on tap. Other browsers (and older iOS) receive the same JSON in the service worker's
 * push event, which shows it itself (see public/push-sw.js in nysos-app).
 * Action buttons are not supported by iOS web apps, so the tap opens a one-tap "¿Tomado?" screen.
 */
export function reminderPayload(appOrigin: string, day: string, due: Pick<ReminderLike, 'supplementId' | 'name' | 'emoji' | 'dose'>[]) {
  const names = due.map((r) => `${r.emoji} ${r.name}`.trim());
  const one = due.length === 1 ? due[0]! : null;
  const url = new URL('/entreno/recordatorio', appOrigin);
  url.searchParams.set('dia', day);
  url.searchParams.set('ids', due.map((r) => r.supplementId).join(','));
  return {
    web_push: 8030,
    notification: {
      title: one ? `Toca ${one.name}` : 'Toca tomar tus suplementos',
      body: one ? `${one.dose ? `${one.dose} · ` : ''}Pulsa para marcarlo como tomado o no.` : `${names.join(' · ')}\nPulsa para marcarlos como tomados o no.`,
      navigate: url.toString(),
      lang: 'es-ES',
      dir: 'ltr',
      silent: false,
      tag: `supp-${day}-${due.map((r) => r.supplementId).join('-')}`.slice(0, 120),
    },
  };
}
