/** Servicios push de los navegadores: Apple, Chrome/Edge/Android (FCM), Firefox y Windows (WNS). */
const HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

/**
 * El endpoint lo manda el cliente y la API le hace un POST: sin esta lista serviría para alcanzar la red interna del
 * VPS (SSRF) y leer la respuesta en el diagnóstico de avisos.
 */
export function isPushEndpoint(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const u = new URL(endpoint);
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && HOSTS.some((h) => h.test(u.hostname));
}
