import { z } from 'zod';

/** Compose passes unset optional variables as "": treat them as missing. */
const emptyAsUndefined = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === '' ? undefined : v), schema);

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url(),
  ENCRYPTION_KEY: z.string().regex(/^[0-9a-f]{64}$/i, 'ENCRYPTION_KEY must be 32 bytes in hex'),
  JWT_SECRET: z.string().min(32),
  APP_ORIGIN: z.url(),
  RP_ID: z.string().min(1),
  RP_NAME: z.string().default("NySo's"),
  TZ: z.string().default('Europe/Madrid'),
  /** Directory for original activity files from Garmin (mounted volume in production). */
  DATA_DIR: z.string().optional(),
  /** Optional: Garmin Personal API key managed in Doppler instead of the PWA. */
  GARMIN_API_KEY: emptyAsUndefined(z.string().min(10).optional()),
  GARMIN_KEY_EXPIRES_ON: emptyAsUndefined(z.iso.date().optional()),
  /** Owner of GARMIN_API_KEY (login/email). Not needed with a single user. */
  GARMIN_USER: emptyAsUndefined(z.string().min(1).optional()),
  /** Garmin syncs only on demand (Fitness open in the PWA) and at most once per this many hours. */
  GARMIN_MIN_SYNC_HOURS: z.coerce.number().positive().default(3),
  ALLOW_SIGNUP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    console.error('Invalid environment:', z.prettifyError(parsed.error));
    process.exit(1);
  }
  return parsed.data;
}
