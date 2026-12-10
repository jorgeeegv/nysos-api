/**
 * Crea o actualiza un usuario de prueba saltándose las reglas de registro.
 * Solo para desarrollo local: se niega a ejecutarse con NODE_ENV=production.
 * Uso: pnpm seed:user <usuario> <contraseña>
 */
import { eq } from 'drizzle-orm';
import { loadEnv } from '../config.js';
import { createDb } from '../db/client.js';
import { users } from '../db/schema/index.js';
import { hashPassword } from '../modules/auth/service.js';

const env = loadEnv();
if (env.NODE_ENV === 'production') {
  console.error('seed-user está deshabilitado en producción');
  process.exit(1);
}

const [username, password] = process.argv.slice(2);
if (!username || !password) {
  console.error('Uso: pnpm seed:user <usuario> <contraseña>');
  process.exit(1);
}

const { db, pool } = createDb(env.DATABASE_URL);
try {
  const login = username.toLowerCase();
  const passwordHash = await hashPassword(password);
  const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, login));
  if (existing) {
    await db.update(users).set({ passwordHash }).where(eq(users.id, existing.id));
    console.log(`Usuario "${login}" actualizado`);
  } else {
    await db.insert(users).values({ email: login, passwordHash });
    console.log(`Usuario "${login}" creado`);
  }
} finally {
  await pool.end();
}
