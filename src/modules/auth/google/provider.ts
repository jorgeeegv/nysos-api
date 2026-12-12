import * as oidc from 'openid-client';

/** Claims del ID token que usamos. Google firma el token; openid-client valida firma, iss, aud, exp y nonce. */
export interface OidcClaims {
  sub: string;
  email?: string;
  email_verified?: boolean;
  /** Dominio de Google Workspace: solo presente en cuentas gestionadas. */
  hd?: string;
}

export interface OidcProvider {
  authorizationUrl(p: { state: string; nonce: string; codeChallenge: string; redirectUri: string }): Promise<URL>;
  /** Canjea el código (con PKCE) y devuelve los claims ya validados del ID token. */
  exchange(p: { callbackUrl: URL; codeVerifier: string; state: string; nonce: string }): Promise<OidcClaims>;
}

const GOOGLE_ISSUER = new URL('https://accounts.google.com');

export function googleProvider(opts: { clientId: string; clientSecret: string }): OidcProvider {
  // Discovery perezoso y cacheado: el arranque no depende de la red; si falla se reintenta en la siguiente petición.
  let config: Promise<oidc.Configuration> | null = null;
  const getConfig = () => {
    config ??= oidc.discovery(GOOGLE_ISSUER, opts.clientId, opts.clientSecret).catch((err: unknown) => {
      config = null;
      throw err;
    });
    return config;
  };

  return {
    async authorizationUrl({ state, nonce, codeChallenge, redirectUri }) {
      return oidc.buildAuthorizationUrl(await getConfig(), {
        redirect_uri: redirectUri,
        scope: 'openid email',
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        // Siempre deja elegir cuenta (útil con varias cuentas de Google en el móvil).
        prompt: 'select_account',
      });
    },
    async exchange({ callbackUrl, codeVerifier, state, nonce }) {
      const tokens = await oidc.authorizationCodeGrant(await getConfig(), callbackUrl, {
        pkceCodeVerifier: codeVerifier,
        expectedState: state,
        expectedNonce: nonce,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error('id_token_missing');
      return {
        sub: claims.sub,
        email: typeof claims.email === 'string' ? claims.email : undefined,
        email_verified: claims.email_verified === true,
        hd: typeof claims.hd === 'string' ? claims.hd : undefined,
      };
    },
  };
}
