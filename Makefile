# Windows (make lanzado desde PowerShell o cmd): GNU make usaría cmd.exe y fallaría con `VAR=valor cmd`.
# Usamos el bash de Git for Windows: se antepone su bin al PATH (también evita el bash.exe de WSL) y
# .SHELLFLAGS hace que cada receta pase por bash (sin él, make lanza las órdenes simples con CreateProcess).
# Si Git no está en la ruta por defecto: make <objetivo> GIT_BIN="D:/ruta/Git/bin"
ifeq ($(OS),Windows_NT)
GIT_BIN ?= C:/Program Files/Git/bin
_space := $() $()
ifeq ($(wildcard $(subst $(_space),\ ,$(GIT_BIN))/bash.exe),)
$(error No encuentro bash.exe en "$(GIT_BIN)". Instala Git for Windows o indica la ruta: make <objetivo> GIT_BIN="D:/ruta/Git/bin")
endif
export PATH := $(GIT_BIN);$(PATH)
.SHELLFLAGS := -o pipefail -c
endif
SHELL := bash
# nysos-api: comandos de desarrollo. Los secretos los inyecta Doppler (proyecto nysos, config dev).
# Autenticación de Doppler, una de las dos (el token nunca se escribe en este fichero):
#   - doppler login                         recomendado; el token queda en el llavero del sistema
#   - export DOPPLER_TOKEN=dp.st.dev.xxxx    service token de la config dev
.DEFAULT_GOAL := help
DOPPLER_PROJECT ?= nysos
DOPPLER_CONFIG  ?= dev

ifdef DOPPLER_TOKEN
DOPPLER_RUN := doppler run --
else
DOPPLER_RUN := doppler run --project $(DOPPLER_PROJECT) --config $(DOPPLER_CONFIG) --
endif

REQUIRED_VARS := DATABASE_URL ENCRYPTION_KEY JWT_SECRET APP_ORIGIN RP_ID

.PHONY: help install dev worker test lint typecheck check build migrate db-generate openapi doppler-check seed-user

help: ## Lista los comandos
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-14s %s\n", $$1, $$2}'

doppler-check: ## Comprueba que Doppler responde y que existen las variables necesarias
	@command -v doppler >/dev/null || { echo "Instala Doppler CLI: https://docs.doppler.com/docs/install-cli"; exit 1; }
	@$(DOPPLER_RUN) node -e 'const m=process.argv.slice(1).filter(v=>!process.env[v]); if(m.length){console.error("Faltan en Doppler: "+m.join(", ")); process.exit(1)} console.log("Doppler OK")' $(REQUIRED_VARS)

install: ## Instala dependencias
	pnpm install

dev: doppler-check ## API en http://localhost:3000 (docs en /docs); aplica migraciones al arrancar
	$(DOPPLER_RUN) pnpm dev

worker: doppler-check ## Worker de jobs (la sync de Garmin es bajo demanda desde la PWA)
	$(DOPPLER_RUN) pnpm dev:worker

test: ## Tests unitarios
	pnpm test

lint: ## ESLint
	pnpm lint

typecheck: ## TypeScript
	pnpm typecheck

check: lint typecheck test ## Lint + tipos + tests

build: ## Compila a dist/
	pnpm build

migrate: build ## Aplica migraciones sin arrancar la API
	$(DOPPLER_RUN) pnpm db:migrate

db-generate: ## Genera una migración tras cambiar src/db/schema
	pnpm db:generate

openapi: ## Regenera openapi.json (lo consume nysos-app)
	pnpm openapi

seed-user: doppler-check ## Usuario de prueba en local: make seed-user U=jorge P=jorge (no en producción)
	@test -n "$(U)" -a -n "$(P)" || { echo "Uso: make seed-user U=<usuario> P=<contraseña>"; exit 1; }
	$(DOPPLER_RUN) pnpm -s seed:user "$(U)" "$(P)"
