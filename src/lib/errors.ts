import { DrizzleQueryError } from 'drizzle-orm';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

/** Lo que se registra de un error de BD: sin los parámetros, que llevan datos del usuario (emails, hashes, importes). */
export function safeError(err: unknown) {
  if (!(err instanceof DrizzleQueryError)) return err;
  const cause = err.cause as (Error & { code?: string }) | undefined;
  return { type: 'DrizzleQueryError', query: err.query, code: cause?.code, message: cause?.message, stack: cause?.stack };
}

/**
 * El mensaje de un fallo interno no sale de la API: el de Drizzle incluye la consulta SQL y sus parámetros.
 * Los errores 4xx (validación, límites) mantienen su formato.
 */
export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err.statusCode && err.statusCode < 500) return reply.send(err);
  const pgCode = err instanceof DrizzleQueryError ? (err.cause as { code?: string } | undefined)?.code : undefined;
  // Clase 22 de Postgres (data exception): el dato no cabe en la columna o lleva caracteres no válidos.
  const status = pgCode?.startsWith('22') ? 400 : 500;
  if (status === 500) req.log.error({ err: safeError(err) }, 'request failed');
  // Ya serializado: el esquema de respuesta de la ruta no se aplica a este cuerpo.
  return reply
    .code(status)
    .type('application/json; charset=utf-8')
    .send(JSON.stringify({ error: status === 400 ? 'invalid_data' : 'internal_error' }));
}
