# nysos-api

API y worker de NySo's: entrenamiento (Garmin), economía y simulador de reparto.

Stack: Node 26 LTS · Fastify 5 · Zod 4 · Drizzle ORM · PostgreSQL 18 · pg-boss.

## Desarrollo

```bash
doppler login        # una vez; o export DOPPLER_TOKEN=<service token dev>
make install
make dev             # API en :3000, docs en /docs
make worker          # worker de jobs (sync Garmin cada 30 min)
make check           # lint + tipos + tests
make help            # resto de comandos
```

Para levantar todo el entorno local (Postgres + API + worker + PWA) usa `make dev` en `nysos-infra`.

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
    integrations/garmin/     cliente Garmin Personal API (mismos endpoints que el cliente oficial de Garmin), mappers y sync
    training/                lectura de salud diaria y actividades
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
| `DATA_DIR` | Carpeta para ficheros de actividad de Garmin (opcional; en local `./data`) |
| `GARMIN_API_KEY` | Opcional: clave de la Garmin Personal API gestionada en Doppler (`make garmin-key` en nysos-infra) |
| `GARMIN_KEY_EXPIRES_ON` | Opcional: caducidad de la clave (`YYYY-MM-DD`), se muestra en la PWA |
| `GARMIN_USER` | Opcional: login del dueño de la clave; no hace falta si solo hay un usuario |
| `PORT`, `TZ`, `NODE_ENV` | No secretos, con valor por defecto |

La clave de Garmin se guarda siempre cifrada con AES-256-GCM (`ENCRYPTION_KEY`), venga de Doppler o de la PWA.
En CI solo se usan valores ficticios de test.

## Convenciones

- Dinero en céntimos (`bigint`) + código de moneda ISO 4217.
- Todas las consultas filtran por `userId` del JWT.
- `pnpm openapi` genera `openapi.json`, del que `nysos-app` genera su cliente tipado.

## Pendiente

- F1: recurrentes, inversiones (flujos, valoraciones, XIRR), escenarios guardados.
- F2: parseo de los .FIT descargados a `activity_samples`; VO2 máx (`/metrics-service/metrics/maxmet/daily`).
- Passkeys (WebAuthn) con `@simplewebauthn/server` (tabla `passkeys` ya creada).

## Garmin

1. Crea tu clave en Garmin Connect web, en Personal API Key (elige caducidad; solo se muestra una vez).
2. Guárdala de una de estas dos formas:
   - **Doppler** (recomendado): `make garmin-key` en nysos-infra. Al arrancar, la API la asocia a tu usuario
     (o al de `GARMIN_USER`), la cifra en la BD y lanza un backfill de 30 días. Si la rotas en Doppler, basta con
     reiniciar la API. Mientras exista `GARMIN_API_KEY`, la PWA no permite cambiarla ni desconectarla (409).
   - **PWA** (Entreno, Conectar Garmin): la API la valida pidiendo un token, la cifra y lanza el backfill.
3. Después el worker sincroniza los últimos 3 días cada 30 min. También puedes forzarlo desde la PWA.

Datos: resumen diario (pasos, FC en reposo, estrés, Body Battery, calorías, minutos de intensidad, SpO2, respiración),
sueño (duración y puntuación), HRV nocturna y actividades, más el fichero original (ZIP con el .FIT) en `DATA_DIR`.
Cada fila guarda el JSON original de Garmin en `raw` por si hay que remapear campos.
