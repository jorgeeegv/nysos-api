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
  /** Web Push (recordatorios). Sin las dos claves la función queda desactivada. `make vapid-keys` en nysos-infra. */
  VAPID_PUBLIC_KEY: emptyAsUndefined(z.string().min(40).optional()),
  VAPID_PRIVATE_KEY: emptyAsUndefined(z.string().min(20).optional()),
  /** mailto: o https: de contacto. Apple rechaza localhost; por defecto APP_ORIGIN. */
  VAPID_SUBJECT: emptyAsUndefined(z.string().regex(/^(mailto:|https:)/).optional()),
  /**
   * Inicio de sesión con Google (OpenID Connect). Sin ID y secreto el botón no aparece.
   * Cliente OAuth "Aplicación web" en Google Cloud Console; redirect por defecto: APP_ORIGIN/api/auth/google/callback.
   */
  GOOGLE_CLIENT_ID: emptyAsUndefined(z.string().regex(/\.apps\.googleusercontent\.com$/, 'GOOGLE_CLIENT_ID must end with .apps.googleusercontent.com').optional()),
  GOOGLE_CLIENT_SECRET: emptyAsUndefined(z.string().min(10).optional()),
  GOOGLE_REDIRECT_URI: emptyAsUndefined(z.url().optional()),
  /**
   * Email del administrador. Si existe, solo ese email puede crear usuario (registro o Google) y el resto de
   * intentos quedan como solicitudes de acceso que aprueba él en Ajustes. Sin él rige ALLOW_SIGNUP (solo desarrollo).
   */
  OWNER_EMAIL: emptyAsUndefined(z.email().transform((v) => v.toLowerCase()).optional()),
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

/** Claves VAPID para Web Push, o null si no están configuradas. */
export function vapidFromEnv(env: Env): { subject: string; publicKey: string; privateKey: string } | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null;
  const subject = env.VAPID_SUBJECT ?? (env.APP_ORIGIN.startsWith('https:') ? env.APP_ORIGIN : 'mailto:admin@example.com');
  return { subject, publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
}

/** Configuración de Google, o null si falta el ID o el secreto. */
export function googleFromEnv(env: Env): { clientId: string; clientSecret: string; redirectUri: string } | null {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  const redirectUri = env.GOOGLE_REDIRECT_URI ?? new URL('/api/auth/google/callback', env.APP_ORIGIN).href;
  return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, redirectUri };
}
