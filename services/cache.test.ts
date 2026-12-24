const originalEnv = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  jest.restoreAllMocks();
  jest.dontMock('@upstash/redis');
  jest.resetModules();
});

function mockRedisClient() {
  const ctor = jest.fn().mockImplementation(() => ({}));
  jest.doMock('@upstash/redis', () => ({ Redis: ctor }));
  jest.resetModules();
  return ctor;
}

describe('getCounterClient constructor options', () => {
  it('creates the production counter client with retries off', async () => {
    process.env.KV_REST_API_URL = 'https://redis.example';
    process.env.KV_REST_API_TOKEN = 'token-value';
    delete process.env.VERCEL_ENV;
    const ctor = mockRedisClient();
    const cache = await import('./cache.js');
    ctor.mockClear();
    const target = cache.getCounterClient();
    expect(target?.prefix).toBe('');
    expect(ctor).toHaveBeenCalledWith({
      url: 'https://redis.example',
      token: 'token-value',
      retry: { retries: 0 },
    });
  });

  it('creates the preview counter client with retries off', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.KV_REST_API_URL = 'https://redis.example';
    process.env.KV_REST_API_TOKEN = 'token-value';
    process.env.PREVIEW_LETTER_COUNTERS = '1';
    const ctor = mockRedisClient();
    const cache = await import('./cache.js');
    ctor.mockClear();
    const target = cache.getCounterClient();
    expect(target?.prefix).toBe('preview:');
    expect(ctor).toHaveBeenCalledWith({
      url: 'https://redis.example',
      token: 'token-value',
      retry: { retries: 0 },
    });
  });

  it('sends a refund once, even when the reply is lost', async () => {
    process.env.KV_REST_API_URL = 'https://redis.example';
    process.env.KV_REST_API_TOKEN = 'token-value';
    delete process.env.VERCEL_ENV;
    jest.resetModules();
    const originalFetch = global.fetch;
    const send = jest.fn().mockRejectedValue(new Error('socket hang up'));
    global.fetch = send as unknown as typeof fetch;
    try {
      const cache = await import('./cache.js');
      await expect(cache.getCounterClient()!.client.incrby('k', -5)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
