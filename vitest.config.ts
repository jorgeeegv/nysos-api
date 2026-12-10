import { defineConfig } from 'vitest/config';

// Las migraciones se aplican una sola vez antes de todos los tests (los de integración corren en paralelo).
export default defineConfig({ test: { globalSetup: ['./src/test/global-setup.ts'] } });
