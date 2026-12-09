import { describe, it, expect, vi } from 'vitest';
import { FeatureflipApi, ApiError, enc } from '../src/client.js';
import pkg from '../package.json';

const noSleep = async (_ms: number) => {};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('FeatureflipApi.request', () => {
  it('sends bearer auth, JSON headers, and builds query strings (skipping undefined)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { items: [] }));
    const api = new FeatureflipApi({ token: 'ffp_t', baseUrl: 'https://api.test', fetchImpl });

    await api.request('GET', '/api/v1/orgs/acme/projects', { query: { limit: 5, cursor: undefined } });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.test/api/v1/orgs/acme/projects?limit=5');
    expect(init.method).toBe('GET');
    expect(init.headers['Authorization']).toBe('Bearer ffp_t');
    expect(init.headers['Accept']).toBe('application/json');
    expect(init.body).toBeUndefined();
  });

  it('identifies itself as featureflip-mcp/<package version> on every request', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(200, {}));
    const api = new FeatureflipApi({ token: 'ffp_t', baseUrl: 'https://api.test', fetchImpl });

    await api.request('GET', '/api/v1/orgs/acme/projects');
    await api.request('POST', '/api/v1/orgs/a/projects/p/flags', { body: {}, idempotencyKey: 'k' });

    // Read the version from the manifest the publish workflow writes, not from PKG_VERSION, so a
    // regression to a hand-kept literal fails here instead of agreeing with itself.
    const expected = `featureflip-mcp/${pkg.version}`;
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    for (const [, init] of fetchImpl.mock.calls) expect(init.headers['User-Agent']).toBe(expected);
  });

  it('sends X-Featureflip-Client: mcp/<package version> on every request', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => jsonResponse(200, {}));
    const api = new FeatureflipApi({ token: 'ffp_t', baseUrl: 'https://api.test', fetchImpl });

    await api.request('GET', '/api/v1/orgs/acme/projects');
    await api.request('POST', '/api/v1/orgs/a/projects/p/flags', { body: {}, idempotencyKey: 'k' });
    await api.requestWithEtag('PUT', '/api/v1/orgs/a/projects/p/flags/f', { body: {}, ifMatch: '"1"' });

    // The server records versions written through this header as source "mcp", not "api".
    expect(fetchImpl.mock.calls).toHaveLength(3);
    for (const [, init] of fetchImpl.mock.calls) expect(init.headers['X-Featureflip-Client']).toBe(`mcp/${pkg.version}`);
  });

  it('serializes bodies and sets Content-Type + Idempotency-Key', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(201, { key: 'new-flag' }));
    const api = new FeatureflipApi({ token: 'ffs_t', baseUrl: 'https://api.test', fetchImpl });

    const out = await api.request<{ key: string }>('POST', '/api/v1/orgs/a/projects/p/flags', {
      body: { key: 'new-flag' },
      idempotencyKey: 'idem-1',
    });

    const [, init] = fetchImpl.mock.calls[0];
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers['Idempotency-Key']).toBe('idem-1');
    expect(JSON.parse(init.body)).toEqual({ key: 'new-flag' });
    expect(out.key).toBe('new-flag');
  });

  it('returns undefined for 204 responses', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    await expect(api.request('DELETE', '/api/v1/orgs/a/projects/p/flags/f')).resolves.toBeUndefined();
  });

  it('throws ApiError carrying the error envelope', async () => {
    const envelope = {
      error: 'not_found',
      message: 'Flag not found',
      did_you_mean: ['checkout-v2'],
      docs_url: 'https://featureflip.io/docs/management-api/errors/not_found',
    };
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(404, envelope));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });

    const err = await api.request('GET', '/api/v1/orgs/a/projects/p/flags/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).envelope).toEqual(envelope);
  });

  it.each([
    ['ffs_abc', true],
    ['ffp_abc', false],
  ])('marks an error answered to token %s as a service token: %s (#6611)', async (token, serviceToken) => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(409, { error: 'approval_required', message: 'm' }));
    const api = new FeatureflipApi({ token, baseUrl: 'https://api.test', fetchImpl });

    const err = await api.request('PUT', '/api/v1/orgs/a/projects/p/flags/x', { body: {} }).catch((e: unknown) => e);
    expect((err as ApiError).serviceToken).toBe(serviceToken);
  });

  it('synthesizes an envelope for non-JSON error bodies', async () => {
    const fetchImpl = vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep: noSleep });
    const err = await api.request('GET', '/api/v1/me').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).envelope.error).toBe('http_502');
  });

  it('sends If-Match when ifMatch is set, and not otherwise', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    await api.request('PUT', '/x', { body: {}, ifMatch: '"v1"' });
    await api.request('PUT', '/x', { body: {} });
    expect(fetchImpl.mock.calls[0][1].headers['If-Match']).toBe('"v1"');
    expect(fetchImpl.mock.calls[1][1].headers['If-Match']).toBeUndefined();
  });

  it('quotes a bare ifMatch, and leaves a quoted or weak one alone', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    for (const v of ['abc', '"abc"', 'W/"abc"']) await api.request('PUT', '/x', { body: {}, ifMatch: v });
    expect(fetchImpl.mock.calls.map((c) => c[1].headers['If-Match'])).toEqual(['"abc"', '"abc"', 'W/"abc"']);
  });

  it('sends reason as X-Intent-Reason, and omits a blank one', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    await api.request('POST', '/x', { body: {}, reason: 'Incident 42' });
    await api.request('POST', '/x', { body: {}, reason: '  ' });
    await api.request('POST', '/x', { body: {} });
    expect(fetchImpl.mock.calls[0][1].headers['X-Intent-Reason']).toBe('Incident%2042');
    expect(fetchImpl.mock.calls[1][1].headers['X-Intent-Reason']).toBeUndefined();
    expect(fetchImpl.mock.calls[2][1].headers['X-Intent-Reason']).toBeUndefined();
  });

  it('percent-encodes a non-ASCII or multi-line reason so fetch accepts it', async () => {
    const fetchImpl = vi.fn().mockImplementation(async () => new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    for (const reason of ['Incident 42 — rollback ✅ “quoted”', 'line one\nline two']) {
      await api.request('POST', '/x', { body: {}, reason });
      const sent = fetchImpl.mock.calls.at(-1)![1].headers['X-Intent-Reason'];
      expect(sent).toMatch(/^[\x20-\x7e]+$/);
      expect(decodeURIComponent(sent)).toBe(reason);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('keeps X-Intent-Reason on a retried attempt', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep: noSleep });
    await api.request('POST', '/x', { body: {}, reason: 'Incident 42' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][1].headers['X-Intent-Reason']).toBe('Incident%2042');
  });

  it('requestWithEtag returns the body and the ETag header', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ key: 'f' }), { status: 200, headers: { 'content-type': 'application/json', ETag: '"abc"' } }),
    );
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    await expect(api.requestWithEtag('GET', '/x')).resolves.toEqual({ data: { key: 'f' }, etag: '"abc"' });
  });

  it('requestWithEtag leaves etag undefined when the response has none', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { key: 'f' }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl });
    expect((await api.requestWithEtag('GET', '/x')).etag).toBeUndefined();
  });

  it('never retries a 412', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(412, { error: 'precondition_failed', message: 'changed' }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep: noSleep });
    const err = await api.request('PUT', '/x', { body: {}, ifMatch: '"v1"' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(412);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a PUT carrying If-Match retries a 503 but not a 502/504, which may already have applied', async () => {
    for (const status of [502, 504]) {
      const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status }));
      const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep: noSleep });
      await api.request('PUT', '/x', { body: {}, ifMatch: '"v1"' }).catch(() => undefined);
      expect(fetchImpl, `status ${status}`).toHaveBeenCalledTimes(1);
    }
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep: noSleep });
    await api.request('PUT', '/x', { body: {}, ifMatch: '"v1"' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('a PUT carrying If-Match does not retry a dropped connection', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const api = new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep: noSleep });
    await expect(api.request('PUT', '/x', { body: {}, ifMatch: '"v1"' })).rejects.toThrow('fetch failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('FeatureflipApi.request transient retry', () => {
  const connectError = () => new TypeError('fetch failed');

  function sequence(...steps: (number | Error)[]) {
    return vi.fn(async () => {
      const step = steps.shift();
      if (step === undefined) throw new Error('fetch called more times than scripted');
      if (step instanceof Error) throw step;
      return step === 204 ? new Response(null, { status: 204 }) : jsonResponse(step, { error: `e${step}`, message: `status ${step}` });
    });
  }

  function apiWith(fetchImpl: ReturnType<typeof sequence>, sleep = vi.fn(noSleep)) {
    return { api: new FeatureflipApi({ token: 't', baseUrl: 'https://api.test', fetchImpl, sleep }), sleep };
  }

  it.each([502, 503, 504])('retries a GET after %i and returns the eventual success', async (status) => {
    const fetchImpl = sequence(status, 200);
    const { api } = apiWith(fetchImpl);
    await expect(api.request('GET', '/api/v1/me')).resolves.toEqual({ error: 'e200', message: 'status 200' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries a GET after a network error', async () => {
    const fetchImpl = sequence(connectError(), 204);
    const { api } = apiWith(fetchImpl);
    await expect(api.request('GET', '/api/v1/me')).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('gives up after 3 attempts, backing off between them, and surfaces the last error', async () => {
    const fetchImpl = sequence(503, 503, 503);
    const { api, sleep } = apiWith(fetchImpl);
    const err = await api.request('PUT', '/api/v1/x', { body: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(503);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([250, 1000]);
  });

  it('rethrows the last network error once attempts are exhausted', async () => {
    const fetchImpl = sequence(connectError(), connectError(), connectError());
    const { api } = apiWith(fetchImpl);
    await expect(api.request('DELETE', '/api/v1/x')).rejects.toThrow('fetch failed');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('retries a POST carrying an Idempotency-Key on 502, reusing the same key', async () => {
    const fetchImpl = sequence(502, 201);
    const { api } = apiWith(fetchImpl);
    await api.request('POST', '/api/v1/flags', { body: { key: 'k' }, idempotencyKey: 'idem-1' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const keys = fetchImpl.mock.calls.map((c) => (c as unknown as [string, RequestInit])[1].headers as Record<string, string>);
    expect(keys.map((h) => h['Idempotency-Key'])).toEqual(['idem-1', 'idem-1']);
  });

  it('retries an unkeyed POST on 503, where the request never reached the app', async () => {
    const fetchImpl = sequence(503, 200);
    const { api } = apiWith(fetchImpl);
    await api.request('POST', '/api/v1/flags/f/archive');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([502, 504])('does NOT retry an unkeyed POST on %i, which may have been applied', async (status) => {
    const fetchImpl = sequence(status);
    const { api } = apiWith(fetchImpl);
    await expect(api.request('POST', '/api/v1/flags/f/archive')).rejects.toBeInstanceOf(ApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry an unkeyed POST after a network error', async () => {
    const fetchImpl = sequence(connectError());
    const { api } = apiWith(fetchImpl);
    await expect(api.request('POST', '/api/v1/flags/f/archive')).rejects.toThrow('fetch failed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([400, 401, 404, 409, 429, 500])('does not retry %i', async (status) => {
    const fetchImpl = sequence(status);
    const { api } = apiWith(fetchImpl);
    await expect(api.request('GET', '/api/v1/me')).rejects.toBeInstanceOf(ApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('enc', () => {
  it('URL-encodes path segments', () => {
    expect(enc('my flag/x')).toBe('my%20flag%2Fx');
  });
});
