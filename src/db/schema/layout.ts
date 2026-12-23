import { jsonb, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core';
import type { Layout } from '../../modules/layout/catalog.js';
import { users } from './core.js';

/** Secciones que ve cada usuario, en qué orden y cuál abre primero. Sin fila: aún no ha pasado por el primer uso. */
export const userLayouts = pgTable('user_layouts', {
  userId: uuid()
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  layout: jsonb().$type<Layout>().notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
