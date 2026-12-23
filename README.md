# nysos-api

API y worker de Cultus: entrenamiento (Garmin), economía y simulador de reparto.

Stack: Node 26 LTS · Fastify 5 · Zod 4 · Drizzle ORM · PostgreSQL 18 · pg-boss.

## Desarrollo

```bash
doppler login        # una vez; o export DOPPLER_TOKEN=<service token dev>
make install
make dev             # API en :3000, docs en /docs
make worker          # worker de jobs (sin jobs de Garmin: la sync es bajo demanda)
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
    finance/                 cuentas, categorías, movimientos, resumen mensual, webhook de Atajos y avisos push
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
| `OWNER_EMAIL` | Email del administrador. Solo él puede crear usuario (con Google, o con contraseña si es el primero y `ALLOW_SIGNUP=true`); el resto pide acceso con Google y él lo aprueba en Cuenta |
| `ALLOW_SIGNUP` | Solo sin `OWNER_EMAIL` (desarrollo): `true` hasta crear el primer usuario |
| `DATA_DIR` | Carpeta para ficheros de actividad de Garmin (opcional; en local `./data`) |
| `GARMIN_MIN_SYNC_HOURS` | Horas mínimas entre sincronizaciones con Garmin (por defecto `3`) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Opcional: inicio de sesión con Google (cliente OAuth «Aplicación web»). Sin ellas no aparece el botón |
| `GOOGLE_REDIRECT_URI` | Opcional: por defecto `APP_ORIGIN/api/auth/google/callback` (debe coincidir con la registrada en Google) |
| `PORT`, `TZ`, `NODE_ENV` | No secretos, con valor por defecto |

La clave de Garmin es de cada usuario: la añade en la PWA y se guarda cifrada con AES-256-GCM (`ENCRYPTION_KEY`). No es un hash
porque la API necesita recuperarla para pedir tokens a Garmin. Ningún endpoint la devuelve.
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

1. Cada usuario crea su clave en <https://connect.garmin.com/app/settings/personalApiToken> (elige caducidad; solo se muestra una vez).
2. La pega en la PWA (Cuenta › Garmin). La API la valida pidiendo un token (`PUT /integrations/garmin`), la cifra y lanza el
   backfill de 30 días. Para cambiarla se repite el mismo paso; si la nueva no vale, se conserva la anterior.
3. Después solo se sincroniza **bajo demanda**: la PWA llama a `POST /integrations/garmin/sync` al abrir Fitness con la app
   visible, y la API solo llama a Garmin si la última sincronización tiene más de `GARMIN_MIN_SYNC_HOURS` (3 h). Cada pasada
   pide los últimos 3 días. Hay una sola sincronización a la vez por cuenta y, tras un 429, se respeta el `Retry-After` (o 1 h).

Datos: resumen diario (pasos, FC en reposo, estrés, Body Battery, calorías, minutos de intensidad, SpO2, respiración),
sueño (duración y puntuación), HRV nocturna y actividades, más el fichero original (ZIP con el .FIT) en `DATA_DIR`.
Cada fila guarda el JSON original de Garmin en `raw` por si hay que remapear campos.

## Apple Salud: Atajo de iOS

HealthKit solo está disponible para apps nativas, así que la PWA recibe los datos con un Atajo que llama a
`POST /integrations/apple-health/ingest` (token propio `nyh_…`, se crea en la PWA: Cuenta › Salud del iPhone).

- Cada campo es una lista en texto, un valor por línea, como Atajos convierte una variable con varias muestras:
  `steps` + `stepsDates`, `sleepStages` + `sleepStarts` + `sleepEnds`, `weight` + `weightDates`, `restingHr` + `restingHrDates`.
  Fechas en ISO 8601 (con hora y desfase en el sueño). Todos son opcionales, pero cada grupo va completo.
- La API agrega por día del iPhone: suma pasos, une los tramos de sueño que se pisan y toma el último peso y pulso.
- Los envíos se pueden repetir: cada día se actualiza y no se duplica.
- Se guarda en `apple_health_daily`, aparte de Garmin. `DELETE /integrations/apple-health` revoca el token y borra los datos.
- iOS cierra el acceso a Salud a los 10 minutos de bloquear el iPhone, así que el Atajo tiene que ejecutarse con el móvil desbloqueado.

## Reloj: Garmin o Xiaomi

Cada usuario elige la marca en Cuenta › Reloj (`GET/PUT /integrations/watch`). Xiaomi no publica ninguna API para particulares: Mi Fitness
escribe en Salud de Apple y un Atajo del iPhone lo manda a `POST /integrations/watch/ingest` con un token propio (`nyh_…`, solo se
guarda su SHA-256). Formato: `steps` con líneas `inicio | valor` y `sleep` con líneas `inicio | fin | fase`, fechas ISO 8601 con desfase.
Solo llegan pasos y sueño. Reenviar los últimos días es seguro: nunca baja un dato guardado ni toca los días pasados de Garmin.

## Finanzas: Atajos de iOS y avisos

Los movimientos pueden entrar solos desde el iPhone con un Atajo que llama a `POST /finance/ingest`
(token propio `nyf_…`, no la sesión). Entran como **pendientes** para revisarlos en la app.

1. En la PWA, Ajustes → Finanzas → «Crear token» (se muestra una vez; elige la cuenta por defecto).
2. En Atajos → Automatización, crea una con uno de estos disparadores y la acción «Obtener contenido de URL»
   (POST, JSON, cabecera `Authorization: Bearer nyf_…`):
   - **Transacción** (Cartera, iOS 17+): `{"amount": Importe, "merchant": Comercio, "card": Tarjeta o pase}`.
   - **Notificación** (apps CaixaBank / Cobee): `{"text": Cuerpo de la notificación, "account": "Cobee"}`.
   Activa «Ejecutar inmediatamente».
3. Campos opcionales: `kind` (`income`/`expense`), `account` (nombre de la cuenta), `date` (`YYYY-MM-DD`).

Si el mismo pago llega por los dos disparadores en menos de 15 min (mismo importe, tipo y día) se guarda una vez.
Con VAPID configurado, cada movimiento que entra solo manda un aviso push que abre `/finanzas?revisar=<id>`,
y al llegar al 80 % y al superar el tope de gasto del presupuesto se avisa una vez por mes y nivel.
Ambos avisos se pueden apagar en `PUT /finance/notifications`.
