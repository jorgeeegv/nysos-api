import { describe, expect, it } from 'vitest';
import { dueDay, localClock, reminderPayload, type ReminderLike } from './schedule.js';

const base: ReminderLike = { supplementId: 'omega3', name: 'Omega 3', emoji: '🐟', dose: '1 cápsula', time: '09:00', timeZone: 'Europe/Madrid', enabled: true, lastSentOn: null, takenOn: null };
// 11/12/2026 09:05 en Madrid (UTC+1 en invierno).
const at = (iso: string) => new Date(iso);

describe('recordatorios de suplementos', () => {
  it('calcula día y minuto locales con horario de invierno y verano', () => {
    expect(localClock(at('2026-12-11T08:05:00Z'), 'Europe/Madrid')).toEqual({ day: '2026-12-11', minute: 9 * 60 + 5 });
    expect(localClock(at('2026-07-01T07:00:00Z'), 'Europe/Madrid')).toEqual({ day: '2026-07-01', minute: 9 * 60 });
    expect(localClock(at('2026-12-11T23:30:00Z'), 'Europe/Madrid').day).toBe('2026-12-12');
  });

  it('se envía a su hora y hasta 90 min tarde, no antes ni después', () => {
    expect(dueDay(base, at('2026-12-11T07:59:00Z'))).toBeNull();
    expect(dueDay(base, at('2026-12-11T08:00:00Z'))).toBe('2026-12-11');
    expect(dueDay(base, at('2026-12-11T09:30:00Z'))).toBe('2026-12-11');
    expect(dueDay(base, at('2026-12-11T09:31:00Z'))).toBeNull();
  });

  it('una vez al día y nunca si ya está tomado o desactivado', () => {
    const now = at('2026-12-11T08:10:00Z');
    expect(dueDay({ ...base, lastSentOn: '2026-12-11' }, now)).toBeNull();
    expect(dueDay({ ...base, lastSentOn: '2026-12-10' }, now)).toBe('2026-12-11');
    expect(dueDay({ ...base, takenOn: '2026-12-11' }, now)).toBeNull();
    expect(dueDay({ ...base, enabled: false }, now)).toBeNull();
    expect(dueDay({ ...base, time: '9:00' }, now)).toBeNull();
  });

  it('el mensaje es Declarative Web Push con enlace a la pantalla de confirmación', () => {
    const p = reminderPayload('https://nysos.example', '2026-12-11', [base]);
    expect(p.web_push).toBe(8030);
    expect(p.notification.title).toBe('Toca Omega 3');
    expect(p.notification.navigate).toBe('https://nysos.example/entreno/recordatorio?dia=2026-12-11&ids=omega3');
    const two = reminderPayload('https://nysos.example', '2026-12-11', [base, { ...base, supplementId: 'mg', name: 'Magnesio', emoji: '🌙' }]);
    expect(two.notification.title).toBe('Toca tomar tus suplementos');
    expect(two.notification.body).toContain('🐟 Omega 3 · 🌙 Magnesio');
    expect(new URL(two.notification.navigate).searchParams.get('ids')).toBe('omega3,mg');
  });
});
