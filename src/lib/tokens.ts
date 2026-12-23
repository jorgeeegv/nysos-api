import { createHash, randomBytes } from 'node:crypto';

/** En la BD solo se guarda el SHA-256 del token: buscar por él no depende del valor en claro. */
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** Token de un webhook. El prefijo (como `ghp_` en GitHub) permite detectarlo si se filtra en un log o un repo. */
export const newToken = (prefix: string) => prefix + randomBytes(32).toString('base64url');

/** Token de la cabecera Authorization si es del tipo esperado; null si falta o es de otro tipo. */
export function bearerToken(header: string | undefined, prefix: string): string | null {
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return token.startsWith(prefix) ? token : null;
}
