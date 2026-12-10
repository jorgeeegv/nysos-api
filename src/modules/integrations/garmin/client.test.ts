import { describe, expect, it, vi } from 'vitest';
import { GarminPersonalClient } from './client.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('GarminPersonalClient', () => {
  it('caches the access token until it is close to expiry', async () => {
    let now = 0;
    const fetchMock = vi.fn(async () => json({ access_token: 'tok', expires_in: 3600 }));
    const client = new GarminPersonalClient('key', fetchMock as unknown as typeof fetch, () => now);

    await client.getAccessToken();
    now = 30 * 60 * 1000;
    await client.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    now = 56 * 60 * 1000; // inside the 5 min safety margin
    await client.getAccessToken();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends the API key in the ApiKey authorization scheme', async () => {
    const fetchMock = vi.fn(async (...args: [string, RequestInit?]) => {
      void args;
      return json({ access_token: 'tok' });
    });
    await new GarminPersonalClient('secret', fetchMock as unknown as typeof fetch).getAccessToken();
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'ApiKey secret' });
  });

  it('retries once with a fresh token on 401', async () => {
    const responses = [json({ access_token: 'a' }), json({}, 401), json({ access_token: 'b' }), json({ ok: true })];
    const fetchMock = vi.fn(async () => responses.shift()!);
    const data = await new GarminPersonalClient('k', fetchMock as unknown as typeof fetch).get<{ ok: boolean }>('https://x');
    expect(data.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
