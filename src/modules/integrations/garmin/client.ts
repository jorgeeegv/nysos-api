/**
 * Garmin Connect Personal API client.
 *
 * Auth flow (https://developer.garmin.com/gc-developer-program/personal/personal-api):
 *   POST {TOKEN_URL} with `Authorization: ApiKey <key>` -> access token valid for 24 h.
 * There are no refresh tokens: a new access token is requested when the cached one expires.
 *
 * Data endpoints are documented in Garmin's Swagger for the Personal API; they are mapped in
 * `sync.ts` once validated against a real key (see README, "Pendiente").
 */
const TOKEN_URL =
  'https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token';

const SAFETY_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export class GarminError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GarminError';
  }
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

export class GarminPersonalClient {
  private token: CachedToken | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - SAFETY_MARGIN_MS > this.now()) return this.token.value;

    const res = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { Authorization: `ApiKey ${this.apiKey}`, Accept: 'application/json' },
    });
    if (!res.ok) throw new GarminError(`Token request failed (${res.status})`, res.status);

    const body = (await res.json()) as Record<string, unknown>;
    const value = (body.access_token ?? body.accessToken ?? body.token) as string | undefined;
    if (!value) throw new GarminError('Token response without access token');
    const expiresIn = Number(body.expires_in ?? body.expiresIn);
    this.token = {
      value,
      expiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : DEFAULT_TTL_MS),
    };
    return value;
  }

  /** Authenticated GET against a Personal API data endpoint. Retries once on 401 with a fresh token. */
  async get<T>(url: string): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getAccessToken();
      const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      if (res.status === 401 && attempt === 0) {
        this.token = null;
        continue;
      }
      if (res.status === 429) throw new GarminError('Rate limited by Garmin', 429);
      if (!res.ok) throw new GarminError(`GET ${url} failed (${res.status})`, res.status);
      return (await res.json()) as T;
    }
    throw new GarminError('Unauthorized after token refresh', 401);
  }
}
