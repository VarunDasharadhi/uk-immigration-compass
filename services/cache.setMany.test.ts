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

it('13 setMany splits pipelines into at most 4 MB batches and awaits them one after another', async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.KV_REST_API_URL = 'https://redis.example';
  process.env.KV_REST_API_TOKEN = 'token-value';
  const pipelines: { entries: [string, string][] }[] = [];
  let active = 0;
  let maxActive = 0;
  const fake = {
    get: jest.fn(),
    set: jest.fn(),
    pipeline: jest.fn(() => {
      const entry: { entries: [string, string][] } = { entries: [] };
      const p: any = {
        set(key: string, value: string) {
          entry.entries.push([key, value]);
          return p;
        },
        async exec() {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(resolve => setTimeout(resolve, 5));
          pipelines.push(entry);
          active--;
          return [];
        },
      };
      return p;
    }),
  };
  const FakeCtor = jest.fn().mockImplementation(() => fake);
  jest.doMock('@upstash/redis', () => ({ Redis: FakeCtor }));
  jest.resetModules();
  const cache = await import('./cache.js');
  const large = 'x'.repeat(1_500_000);
  await cache.setMany({ a: large, b: large, c: large, d: large });

  expect(pipelines.length).toBeGreaterThan(1);
  for (const p of pipelines) {
    const bytes = p.entries.reduce((sum, [, value]) => sum + Buffer.byteLength(value, 'utf8'), 0);
    expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
  }
  expect(maxActive).toBe(1);
});
