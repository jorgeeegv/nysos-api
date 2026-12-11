import { afterAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../../../db/client.js';
import { activities, integrations, users } from '../../../db/schema/index.js';
import { encryptSecret } from '../../../lib/crypto.js';
import { GarminError, type GarminPersonalClient } from './client.js';
import { syncIntegration } from './sync.js';

// Integración contra Postgres real: en CI hay servicio postgres y DATABASE_URL; en local se salta si no existe.
const url = process.env.DATABASE_URL;
const KEY = '0'.repeat(64);
const silent = { info: () => {}, warn: () => {} };

describe.skipIf(!url)('sincronización de Garmin', () => {
  const { db, pool } = createDb(url ?? 'postgres://invalid');
  afterAll(() => pool.end());

  it('un fichero de actividad que falla no corta la sincronización', async () => {
    const [user] = await db.insert(users).values({ email: `garmin-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
    const [row] = await db.insert(integrations).values({ userId: user!.id, provider: 'garmin', secretEnc: encryptSecret('k', KEY) }).returning();
    const dataDir = await mkdtemp(join(tmpdir(), 'nysos-'));

    const fake = {
      userSummary: async () => ({ totalSteps: 1000 }),
      dailySleep: async () => null,
      dailyHrv: async () => null,
      searchActivities: async () => [
        { activityId: 1, activityType: { typeKey: 'running' }, startTimeGMT: '2026-12-09 08:00:00', duration: 60 },
        { activityId: 2, activityType: { typeKey: 'running' }, startTimeGMT: '2026-12-09 09:00:00', duration: 60 },
      ],
      downloadActivity: async (id: string | number) => {
        if (String(id) === '1') throw new GarminError('GET /download-service/files/activity/1 failed (406)', 406);
        return new Uint8Array([80, 75]);
      },
    } as unknown as GarminPersonalClient;

    try {
      const r = await syncIntegration({ db, encryptionKey: KEY, timeZone: 'Europe/Madrid', dataDir, log: silent, clientFactory: () => fake }, row!, {
        backfillDays: 1,
      });
      expect(r.error).toBeUndefined();
      expect(r.activities).toBe(2);
      expect(r.files).toBe(1);
      expect(r.filesFailed).toBe(1);

      const [after] = await db.select().from(integrations).where(eq(integrations.id, row!.id));
      expect(after?.lastSyncAt).not.toBeNull();
      expect(after?.lastError).toBeNull();
      const stored = await db.select().from(activities).where(eq(activities.userId, user!.id));
      expect(stored.filter((a) => a.fitPath).map((a) => a.externalId)).toEqual(['2']);
    } finally {
      await db.delete(users).where(eq(users.id, user!.id));
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('respeta el 429: guarda el enfriamiento y no vuelve a llamar a Garmin hasta que pase', async () => {
    const [user] = await db.insert(users).values({ email: `garmin429-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
    const [row] = await db.insert(integrations).values({ userId: user!.id, provider: 'garmin', secretEnc: encryptSecret('k', KEY) }).returning();
    let calls = 0;
    const fake = {
      userSummary: async () => {
        calls++;
        throw new GarminError('Rate limited by Garmin', 429, 60_000);
      },
      dailySleep: async () => null,
      dailyHrv: async () => null,
    } as unknown as GarminPersonalClient;
    const deps = { db, encryptionKey: KEY, timeZone: 'Europe/Madrid', log: silent, clientFactory: () => fake };
    try {
      const first = await syncIntegration(deps, row!, { backfillDays: 1 });
      expect(first.error).toMatch(/^Rate limited by Garmin until /);
      const [after] = await db.select().from(integrations).where(eq(integrations.id, row!.id));
      expect(after?.rateLimitedUntil?.getTime()).toBeGreaterThan(Date.now() + 30_000);
      expect(after?.syncLockedUntil).toBeNull();

      const second = await syncIntegration(deps, after!, { backfillDays: 1 });
      expect(second.error).toMatch(/^Rate limited by Garmin until /);
      expect(calls).toBe(1);
    } finally {
      await db.delete(users).where(eq(users.id, user!.id));
    }
  });

  it('no lanza dos sincronizaciones a la vez de la misma cuenta', async () => {
    const [user] = await db.insert(users).values({ email: `garminlock-${Date.now()}@test.local`, passwordHash: 'x' }).returning();
    const [row] = await db
      .insert(integrations)
      .values({ userId: user!.id, provider: 'garmin', secretEnc: encryptSecret('k', KEY), syncLockedUntil: new Date(Date.now() + 60_000) })
      .returning();
    try {
      const r = await syncIntegration(
        { db, encryptionKey: KEY, timeZone: 'Europe/Madrid', log: silent, clientFactory: () => ({}) as GarminPersonalClient },
        row!,
      );
      expect(r.error).toBe('A Garmin sync is already running');
    } finally {
      await db.delete(users).where(eq(users.id, user!.id));
    }
  });
});
