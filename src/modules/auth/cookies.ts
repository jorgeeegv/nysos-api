import type { FastifyReply, FastifyRequest } from 'fastify';

const REFRESH = 'nysos_rt';
const FLOW = 'nysos_oidc';

/**
 * Cookies de autenticación. En producción llevan el prefijo `__Host-`: el navegador solo las acepta de este mismo host
 * y por HTTPS. Sin él, cualquier otro subdominio de sslip.io (que no está en la Public Suffix List) podría plantar la
 * suya y dejar a la víctima dentro de una cuenta ajena. En local no hay HTTPS y se usan los nombres sin prefijo.
 */
export function authCookies(secure: boolean) {
  const name = (base: string) => (secure ? `__Host-${base}` : base);
  const refresh = name(REFRESH);
  const flow = name(FLOW);
  const base = { httpOnly: true, secure, path: '/' } as const;

  return {
    /** Lee también la cookie anterior al prefijo para no cerrar las sesiones abiertas; se cambia en la primera renovación. */
    readRefresh: (req: FastifyRequest): string | undefined => req.cookies[refresh] ?? req.cookies[REFRESH],
    setRefresh(reply: FastifyReply, token: string, expires: Date) {
      reply.setCookie(refresh, token, { ...base, sameSite: 'strict', expires });
      if (refresh !== REFRESH) reply.clearCookie(REFRESH, { path: '/' });
    },
    clearRefresh(reply: FastifyReply) {
      reply.clearCookie(refresh, base);
      if (refresh !== REFRESH) reply.clearCookie(REFRESH, { path: '/' });
    },
    readFlow: (req: FastifyRequest): string | undefined => req.cookies[flow],
    /** Lax: la vuelta desde accounts.google.com es una navegación entre sitios y una cookie Strict no llegaría. */
    setFlow: (reply: FastifyReply, value: string, maxAge: number) => reply.setCookie(flow, value, { ...base, sameSite: 'lax', maxAge }),
  };
}
export type AuthCookies = ReturnType<typeof authCookies>;

/**
 * CSRF en las rutas que se autentican con la cookie: el navegador dice desde dónde sale la petición y JavaScript no
 * puede falsearlo. Sin cabecera (navegadores antiguos, curl) se deja pasar: sigue estando SameSite=Strict.
 */
export async function sameOriginOnly(req: FastifyRequest, reply: FastifyReply) {
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') await reply.code(403).send({ error: 'cross_site' });
}
