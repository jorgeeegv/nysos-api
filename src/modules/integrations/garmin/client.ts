/**
 * Garmin Connect Personal API client.
 *
 * Endpoints and auth follow Garmin's official client
 * (https://github.com/garmin/connect-personal-api-python) and Swagger
 * (https://developer.garmin.com/gc-developer-program/personal/swagger-docs/):
 *   POST {BASE}/personalapitoken-service/personal-api/personal-api-key/token
 *        Authorization: ApiKey <key>  ->  JWT access token (exp claim), valid up to 24 h, no refresh.
 *   GET  {BASE}/<service>/...         Authorization: Bearer <jwt>
 */
export const GARMIN_BASE_URL = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const SAFETY_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

/** Retry-After as delay-seconds or HTTP date (RFC 9110). */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

export class GarminError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** For 429: how long Garmin asks us to wait (Retry-After), when it says so. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'GarminError';
  }
}

interface CachedToken {
  value: string;
  expiresAt: number;
}

/** Reads the `exp` claim (seconds) of a JWT without verifying it. */
export function jwtExpiryMs(jwt: string): number | null {
  const payload = jwt.split('.')[1];
  if (!payload) return null;
  try {
    const exp = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** The token endpoint returns a JWT; accept it as raw text, a JSON string or a JSON object. */
export function extractToken(body: string): string | null {
  const text = body.trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const v = obj.access_token ?? obj.accessToken ?? obj.token;
    return typeof v === 'string' ? v : null;
  }
  const unquoted = text.startsWith('"') ? (JSON.parse(text) as string) : text;
  return unquoted.split('.').length === 3 ? unquoted : null;
}

type Query = Record<string, string | number | undefined>;

export class GarminPersonalClient {
  private token: CachedToken | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly baseUrl: string = GARMIN_BASE_URL,
  ) {}

  async getAccessToken(): Promise<string> {
    if (this.token && this.token.expiresAt - SAFETY_MARGIN_MS > this.now()) return this.token.value;

    const res = await this.fetchImpl(this.baseUrl + TOKEN_PATH, {
      method: 'POST',
      headers: { Authorization: `ApiKey ${this.apiKey}` },
    });
    if (res.status === 401 || res.status === 403) throw new GarminError('Garmin rejected the API key (revoked or expired?)', res.status);
    if (!res.ok) throw new GarminError(`Token request failed (${res.status})`, res.status);

    const value = extractToken(await res.text());
    if (!value) throw new GarminError('Token response without a JWT');
    this.token = { value, expiresAt: jwtExpiryMs(value) ?? this.now() + DEFAULT_TTL_MS };
    return value;
  }

  private async request(path: string, query: Query = {}, accept = 'application/json'): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));

    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.getAccessToken();
      const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: accept } });
      if (res.status === 401 && attempt === 0) {
        this.token = null;
        continue;
      }
      if (res.status === 429) throw new GarminError('Rate limited by Garmin', 429, parseRetryAfter(res.headers.get('retry-after'), this.now()));
      if (!res.ok) throw new GarminError(`GET ${path} failed (${res.status})`, res.status);
      return res;
    }
    throw new GarminError('Unauthorized after token refresh', 401);
  }

  async get<T>(path: string, query: Query = {}): Promise<T | null> {
    const res = await this.request(path, query);
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? (JSON.parse(text) as T) : null;
  }

  // --- Wrappers (same paths as Garmin's official client) ---
  userSummary = (date: string) => this.get<Record<string, unknown>>('/usersummary-service/usersummary/daily', { calendarDate: date });
  dailySleep = (date: string) => this.get<Record<string, unknown>>('/sleep-service/sleep/dailySleep', { date });
  dailyHrv = (date: string) => this.get<Record<string, unknown>>(`/hrv-service/hrv/${date}`);
  searchActivities = (startDate: string, endDate: string, start = 0, limit = 100) =>
    this.get<Record<string, unknown>[]>('/activitylist-service/activities/search/activities', { start, limit, startDate, endDate });

  /** Original activity file (ZIP containing the .FIT). */
  async downloadActivity(activityId: string | number): Promise<Uint8Array> {
    // Binary endpoint: Garmin answers 406 to Accept: application/json.
    const res = await this.request(`/download-service/files/activity/${activityId}`, {}, '*/*');
    return new Uint8Array(await res.arrayBuffer());
  }
}
