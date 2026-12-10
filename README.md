# nysos-api

API y worker de NySo's: entrenamiento (Garmin), economía y simulador de reparto.

Stack: Node 26 LTS · Fastify 5 · Zod 4 · Drizzle ORM · PostgreSQL 18 · pg-boss.

## Desarrollo

```bash
doppler login && doppler setup   # proyecto nysos, config dev (una vez)
pnpm install
pnpm db:generate            # tras cambiar src/db/schema
doppler run -- pnpm dev     # API en :3000, docs en /docs
doppler run -- pnpm dev:worker   # worker de jobs (sync Garmin cada 30 min)
pnpm test
```

Las migraciones se aplican solas al arrancar la API (`src/index.ts`).

## Estructura

```
src/
  config.ts                  validación de variables de entorno (Zod)
  server.ts                  Fastify: seguridad, OpenAPI, módulos
  index.ts / worker.ts       entrypoints API y worker (misma imagen)
  db/schema/                 core, training, finance
  modules/
    auth/                    Argon2id + JWT 15 min + refresh opaco con rotación y detección de reutilización
    finance/                 cuentas, categorías, movimientos, resumen mensual
    simulator/               motor de reparto (función pura) + endpoint
    integrations/garmin/     cliente Garmin Personal API + job de sync
drizzle/                     migraciones SQL versionadas
```

## Secretos (Doppler)

Ningún secreto vive en este repo ni en ficheros `.env`. Todos se gestionan en Doppler
(proyecto `nysos`, configs `dev` y `prd`) y se inyectan como variables de entorno con
`doppler run`. `src/config.ts` valida al arrancar que existen y tienen el formato correcto.

| Variable | Descripción |
| --- | --- |
| `DATABASE_URL` | Conexión a PostgreSQL |
| `ENCRYPTION_KEY` | 32 bytes en hex (`openssl rand -hex 32`), cifra secretos en BD |
| `JWT_SECRET` | ≥ 32 caracteres (`openssl rand -base64 48`) |
| `APP_ORIGIN` | Origen de la PWA (CORS) |
| `RP_ID` / `RP_NAME` | WebAuthn (dominio de la app) |
| `ALLOW_SIGNUP` | `true` solo hasta crear tu usuario |
| `PORT`, `TZ`, `NODE_ENV` | No secretos, con valor por defecto |

La clave personal de Garmin no va en Doppler: la introduces desde la app y se guarda
cifrada con AES-256-GCM (`ENCRYPTION_KEY`). En CI solo se usan valores ficticios de test.

## Convenciones

- Dinero en céntimos (`bigint`) + código de moneda ISO 4217.
- Todas las consultas filtran por `userId` del JWT.
- `pnpm openapi` genera `openapi.json`, del que `nysos-app` genera su cliente tipado.

## Pendiente

- F1: recurrentes, inversiones (flujos, valoraciones, XIRR), escenarios guardados.
- F2: mapear los endpoints de datos de la Garmin Personal API (Swagger oficial) a `daily_health` y `activities`; parseo .FIT.
- Passkeys (WebAuthn) con `@simplewebauthn/server` (tabla `passkeys` ya creada).
