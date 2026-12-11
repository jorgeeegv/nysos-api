import { describe, expect, it, vi } from 'vitest';
import { extractToken, GarminError, GarminPersonalClient, jwtExpiryMs, parseRetryAfter } from './client.js';

const jwt = (exp: number) => ['e30', Buffer.from(JSON.stringify({ exp })).toString('base64url'), 'sig'].join('.');
const text = (body: string, status = 200) => new Response(body, { status });

describe('extractToken', () => {
  it('accepts raw JWT, quoted JWT and JSON object', () => {
    const t = jwt(1);
    expect(extractToken(t)).toBe(t);
    expect(extractToken(JSON.stringify(t))).toBe(t);
    expect(extractToken(JSON.stringify({ access_token: t }))).toBe(t);
    expect(extractToken('not-a-jwt')).toBeNull();
  });
});

describe('GarminPersonalClient', () => {
  it('uses the JWT exp claim to cache the token', async () => {
    let now = 0;
    const fetchMock = vi.fn(async () => text(jwt(3600)));
    const client = new GarminPersonalClient('key', fetchMock as unknown as typeof fetch, () => now);
    await client.getAccessToken();
    now = 30 * 60 * 1000;
    await client.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    now = 56 * 60 * 1000; // inside the 5 min safety margin
    await client.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(jwtExpiryMs(jwt(3600))).toBe(3_600_000);
  });

  it('sends ApiKey for the token and Bearer for data, with query params', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push([String(url), init]);
      return calls.length === 1 ? text(jwt(9_999_999_999)) : text('{"totalSteps":1}');
    });
    const data = await new GarminPersonalClient('secret', fetchMock as unknown as typeof fetch).userSummary('2026-12-09');
    expect(data).toEqual({ totalSteps: 1 });
    expect(calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'ApiKey secret' });
    expect(calls[1]?.[0]).toBe('https://personal.connectapi.garmin.com/usersummary-service/usersummary/daily?calendarDate=2026-12-09');
    expect(calls[1]?.[1]?.headers).toMatchObject({ Authorization: expect.stringMatching(/^Bearer /) });
  });

  it('retries once with a fresh token on 401', async () => {
    const responses = [text(jwt(9_999_999_999)), text('', 401), text(jwt(9_999_999_999)), text('{"ok":true}')];
    const fetchMock = vi.fn(async () => responses.shift()!);
    const data = await new GarminPersonalClient('k', fetchMock as unknown as typeof fetch).get<{ ok: boolean }>('/x');
    expect(data?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reports a rejected API key clearly', async () => {
    const fetchMock = vi.fn(async () => text('', 401));
    await expect(new GarminPersonalClient('bad', fetchMock as unknown as typeof fetch).getAccessToken()).rejects.toThrow(/rejected the API key/);
  });
});

describe('downloadActivity', () => {
  it('asks for any content type (Garmin answers 406 to application/json on binary files)', async () => {
    const calls: RequestInit[] = [];
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      calls.push(init ?? {});
      return calls.length === 1 ? text(jwt(9_999_999_999)) : new Response(new Uint8Array([80, 75]), { status: 200 });
    });
    const bytes = await new GarminPersonalClient('k', fetchMock as unknown as typeof fetch).downloadActivity(42);
    expect(bytes).toEqual(new Uint8Array([80, 75]));
    expect(calls[1]?.headers).toMatchObject({ Accept: '*/*' });
  });
});

describe('rate limiting', () => {
  it('parses Retry-After as seconds or HTTP date', () => {
    expect(parseRetryAfter('120', 0)).toBe(120_000);
    expect(parseRetryAfter('Thu, 10 Dec 2026 18:00:00 GMT', Date.parse('2026-12-10T17:00:00Z'))).toBe(3_600_000);
    expect(parseRetryAfter(null, 0)).toBeUndefined();
    expect(parseRetryAfter('soon', 0)).toBeUndefined();
  });

  it('carries Retry-After on a 429', async () => {
    const responses = [text(jwt(9_999_999_999)), new Response('', { status: 429, headers: { 'retry-after': '90' } })];
    const fetchMock = vi.fn(async () => responses.shift()!);
    const err = await new GarminPersonalClient('k', fetchMock as unknown as typeof fetch).get('/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GarminError);
    expect(err).toMatchObject({ status: 429, retryAfterMs: 90_000 });
  });
});
