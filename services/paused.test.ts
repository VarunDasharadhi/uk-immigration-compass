import http from 'http';

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

const mockPaths = [
  '@upstash/redis',
  './cache.js',
  './aiService.js',
  './alerts.js',
  './rateLimit.js',
  './companiesHouse.js',
  './sponsorDirectory.js',
  './industryMapRefresh.js',
];

function freshModules() {
  jest.resetModules();
  for (const p of mockPaths) jest.dontMock(p);
}

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.type = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res;
}

function silentConsole() {
  return (['log', 'info', 'warn', 'error', 'debug'] as const).map(m =>
    jest.spyOn(console, m).mockImplementation(() => {})
  );
}

function startApp(app: any): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        close: () => new Promise<void>(done => server.close(() => done())),
      });
    });
    server.on('error', reject);
  });
}

function httpRequest(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: text }));
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeAiMock() {
  return {
    initCache: jest.fn(),
    getUpdates: jest.fn(),
    getUpdatesArchive: jest.fn(),
    getPetitions: jest.fn(),
    checkSponsor: jest.fn(),
    getSponsorNews: jest.fn(),
    getRecentSponsorChanges: jest.fn(),
    ensureSponsorDataLoaded: jest.fn().mockResolvedValue(undefined),
    simplify: jest.fn(),
  };
}

function makeRateMock() {
  return {
    checkRateLimit: jest.fn().mockResolvedValue({ allowed: true, remaining: 10 }),
    clientKey: jest.fn().mockReturnValue('1.2.3.4'),
  };
}

async function loadServer(opts: { realAlerts?: boolean; cache?: any; ai?: any; rate?: any } = {}) {
  const ai = opts.ai ?? makeAiMock();
  const rate = opts.rate ?? makeRateMock();
  jest.doMock('./aiService.js', () => ai);
  jest.doMock('./rateLimit.js', () => rate);
  jest.doMock('./companiesHouse.js', () => ({ lookupCompany: jest.fn() }));
  jest.doMock('./sponsorDirectory.js', () => ({
    queryDirectory: jest.fn(),
    isValidIndustryId: jest.fn().mockReturnValue(true),
  }));
  jest.doMock('./industryMapRefresh.js', () => ({
    applyStoredIndustryMap: jest.fn().mockResolvedValue(undefined),
  }));
  if (opts.cache) jest.doMock('./cache.js', () => opts.cache);
  if (!opts.realAlerts) {
    jest.doMock('./alerts.js', () => ({
      confirmSubscriber: jest.fn().mockResolvedValue(false),
      unsubscribeByToken: jest.fn().mockResolvedValue(false),
      confirmationPage: jest.fn().mockReturnValue('CONFIRMED'),
      invalidTokenPage: jest.fn().mockReturnValue('BAD TOKEN'),
      unsubscribePage: jest.fn().mockReturnValue('UNSUBSCRIBED'),
    }));
  }
  process.env.VERCEL = '1';
  const mod = await import('../server.js');
  return { app: mod.default, ai, rate };
}

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

test('test_1_letter_route_is_back', async () => {
  const unavailable = 'The Jargon Buster is not available right now. The Home Office explains many of these terms on GOV.UK.';

  freshModules();
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CRON_SECRET;
  const apiRate = makeRateMock();
  const apiAi = makeAiMock();
  jest.doMock('./rateLimit.js', () => apiRate);
  jest.doMock('./aiService.js', () => apiAi);
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy as unknown as typeof fetch;
  const handler = (await import('../api/simplify.js')).default;
  const getRes = mockRes();
  await handler({ method: 'GET', headers: {} } as any, getRes as any);
  expect(getRes.status).toHaveBeenCalledWith(405);
  expect(getRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

  const res = mockRes();
  await handler({ method: 'POST', body: { complexText: 'Complex words' }, headers: {} } as any, res as any);
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(res.json).toHaveBeenCalledWith({ error: unavailable });
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(apiRate.checkRateLimit).not.toHaveBeenCalled();
  expect(apiAi.simplify).not.toHaveBeenCalled();

  freshModules();
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CRON_SECRET;
  const fetchSpy2 = jest.fn();
  global.fetch = fetchSpy2 as unknown as typeof fetch;
  const server = await loadServer();
  const started = await startApp(server.app);
  try {
    const response = await httpRequest(started.port, 'POST', '/api/simplify', { complexText: 'Complex words' });
    expect(response.status).toBe(503);
    expect(JSON.parse(response.body)).toEqual({ error: unavailable });
    expect(fetchSpy2).not.toHaveBeenCalled();
    expect(server.rate.checkRateLimit).not.toHaveBeenCalled();
    expect(server.ai.simplify).not.toHaveBeenCalled();
  } finally {
    await started.close();
  }
});

test('test_2_subscribe_route_closed', async () => {
  freshModules();
  const consoleSpies = silentConsole();
  const getRedisClient = jest.fn().mockReturnValue(null);
  const cache = {
    get: jest.fn(),
    set: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient,
  };
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy as unknown as typeof fetch;
  const server = await loadServer({ realAlerts: true, cache });
  const started = await startApp(server.app);
  try {
    const response = await httpRequest(started.port, 'POST', '/api/alerts/subscribe', { email: 'reader@example.com' });
    expect(response.status).toBe(410);
    expect(JSON.parse(response.body)).toEqual({ error: 'New email sign-ups are closed.' });
    expect(getRedisClient).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(server.rate.checkRateLimit).not.toHaveBeenCalled();
    const logged = consoleSpies.flatMap(s => s.mock.calls).flat().map(String).join(' ');
    expect(logged).not.toContain('reader@example.com');
  } finally {
    await started.close();
  }
});

test('test_3_confirm_and_unsubscribe_routes', async () => {
  freshModules();
  silentConsole();
  const records: Record<string, string> = {
    'reader@example.com': JSON.stringify({ status: 'pending', token: 'tok-1', subscribedAt: '2026-01-01T00:00:00.000Z' }),
  };
  const redis = {
    hgetall: jest.fn(async () => ({ ...records })),
    hset: jest.fn(async (_key: string, fields: Record<string, string>) => {
      Object.assign(records, fields);
      return 1;
    }),
    hdel: jest.fn(async (_key: string, field: string) => {
      delete records[field];
      return 1;
    }),
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    expire: jest.fn().mockResolvedValue(1),
  };
  const cache = {
    get: jest.fn(),
    set: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn().mockReturnValue(redis),
  };
  const server = await loadServer({ realAlerts: true, cache });
  const started = await startApp(server.app);
  try {
    const confirmed = await httpRequest(started.port, 'GET', '/api/alerts/confirm?token=tok-1');
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toContain('Email alerts are paused');
    expect(redis.hset).toHaveBeenCalledWith('alerts:subscribers', {
      'reader@example.com': expect.stringContaining('"status":"confirmed"'),
    });

    const unsubscribed = await httpRequest(started.port, 'GET', '/api/alerts/unsubscribe?token=tok-1');
    expect(unsubscribed.status).toBe(200);
    expect(unsubscribed.body).toContain('You will not receive any more alerts.');
    expect(unsubscribed.body).not.toContain('sign up again');
    expect(redis.hdel).toHaveBeenCalledWith('alerts:subscribers', 'reader@example.com');
  } finally {
    await started.close();
  }
});

test('test_4_nightly_job_refreshes_feeds', async () => {
  freshModules();
  silentConsole();
  const refreshPetitions = jest.fn().mockResolvedValue({});
  const refreshSponsorRegister = jest.fn().mockResolvedValue(undefined);
  const refreshAllHistoryBuckets = jest.fn().mockResolvedValue(undefined);
  jest.doMock('./aiService.js', () => ({
    refreshPetitions,
    refreshSponsorRegister,
    refreshAllHistoryBuckets,
  }));
  process.env.CRON_SECRET = 'test-secret';
  const handler = (await import('../api/cron/refresh.js')).default;

  const res = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, res as any);
  expect(res.status).not.toHaveBeenCalledWith(500);
  const body = res.json.mock.calls[0][0];
  expect(body).toEqual({ ok: true, ts: expect.any(String) });
  expect(refreshPetitions).toHaveBeenCalledTimes(1);
  expect(refreshSponsorRegister).toHaveBeenCalledTimes(1);
  expect(refreshAllHistoryBuckets).toHaveBeenCalledTimes(1);

  refreshPetitions.mockClear();
  refreshSponsorRegister.mockClear().mockRejectedValue(new Error('register down'));
  refreshAllHistoryBuckets.mockClear();
  const failedRes = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, failedRes as any);
  expect(failedRes.status).toHaveBeenCalledWith(500);
  expect(failedRes.json).toHaveBeenCalledWith({ ok: false, failed: ['refreshSponsorRegister', 'publishSponsorStore'] });
  expect(refreshPetitions).toHaveBeenCalledTimes(1);
  expect(refreshAllHistoryBuckets).toHaveBeenCalledTimes(1);
});

test('test_5_nightly_job_no_digest', async () => {
  freshModules();
  silentConsole();
  const sendDigestIfDue = jest.fn().mockResolvedValue({ sent: 1 });
  jest.doMock('./aiService.js', () => ({
    refreshPetitions: jest.fn().mockResolvedValue({}),
    refreshSponsorRegister: jest.fn().mockResolvedValue(undefined),
    refreshAllHistoryBuckets: jest.fn().mockResolvedValue(undefined),
  }));
  jest.doMock('./alerts.js', () => ({ sendDigestIfDue }));
  const fetchSpy = jest.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
  global.fetch = fetchSpy as unknown as typeof fetch;
  process.env.RESEND_API_KEY = 're_test';
  process.env.CRON_SECRET = 'test-secret';
  const handler = (await import('../api/cron/refresh.js')).default;
  const res = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, res as any);
  expect(res.json.mock.calls[0][0]).toEqual({ ok: true, ts: expect.any(String) });
  expect(sendDigestIfDue).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('test_6_failed_email_logs_no_address', async () => {
  freshModules();
  const consoleSpies = silentConsole();
  const address = 'secret@example.com';
  const subscribers = {
    [address]: JSON.stringify({ status: 'confirmed', token: 'tok-1', subscribedAt: '2026-01-01T00:00:00.000Z' }),
  };
  const redis = {
    get: jest.fn().mockResolvedValue(null),
    hgetall: jest.fn(async (key: string) => (key === 'alerts:subscribers' ? { ...subscribers } : {})),
    set: jest.fn().mockResolvedValue('OK'),
    hset: jest.fn().mockResolvedValue(1),
    expire: jest.fn().mockResolvedValue(1),
  };
  jest.doMock('./cache.js', () => ({
    get: jest.fn(),
    set: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn().mockReturnValue(redis),
  }));
  jest.doMock('./aiService.js', () => ({
    getUpdates: jest.fn().mockResolvedValue({
      items: [{
        id: 'u-1',
        title: 'Rule update',
        status: 'In force',
        date: '2026-09-10',
        parsedDate: Date.now() - 60_000,
        category: 'Work',
        summary: '',
        details: '',
        impact: '',
        sources: [],
      }],
    }),
    getRecentSponsorChanges: jest.fn().mockResolvedValue([]),
  }));
  process.env.RESEND_API_KEY = 're_test';
  const alerts = await import('./alerts.js');

  global.fetch = jest.fn().mockResolvedValue({
    ok: false,
    status: 422,
    text: async () => `delivery failed for ${address}`,
  }) as unknown as typeof fetch;
  expect((await alerts.sendDigestIfDue()).sent).toBe(0);
  let logged = consoleSpies.flatMap(s => s.mock.calls).flat().map(String).join(' ');
  expect(logged).not.toContain(address);

  consoleSpies.forEach(s => s.mockClear());
  global.fetch = jest.fn().mockRejectedValue(new Error(`network failed for ${address}`)) as unknown as typeof fetch;
  expect((await alerts.sendDigestIfDue()).sent).toBe(0);
  logged = consoleSpies.flatMap(s => s.mock.calls).flat().map(String).join(' ');
  expect(logged).not.toContain(address);
});

test('test_7_feed_getters_never_fetch', async () => {
  freshModules();
  jest.doMock('./cache.js', () => ({
    get: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue(undefined),
    setMany: jest.fn().mockResolvedValue(undefined),
    has: jest.fn().mockReturnValue(false),
    load: jest.fn(),
    ageMs: jest.fn().mockReturnValue(Infinity),
    getRedisClient: jest.fn().mockReturnValue(null),
  }));
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy as unknown as typeof fetch;
  const aiService = await import('./aiService.js');
  expect(await aiService.getUpdates()).toEqual({ items: [], sources: [] });
  expect(await aiService.getSponsorNews()).toEqual([]);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('test_8_preview_cache_read_only', async () => {
  freshModules();
  process.env.VERCEL_ENV = 'preview';
  process.env.KV_REST_API_URL = 'https://redis.example';
  process.env.KV_REST_API_TOKEN = 'write-token';
  process.env.KV_REST_API_READ_ONLY_TOKEN = 'read-only-token';
  const mockRedisClient = {
    get: jest.fn().mockResolvedValue(JSON.stringify({ data: { from: 'redis' }, savedAt: 1 })),
    set: jest.fn().mockResolvedValue('OK'),
    pipeline: jest.fn(),
  };
  const ctor = jest.fn().mockImplementation(() => mockRedisClient);
  jest.doMock('@upstash/redis', () => ({ Redis: ctor }));
  const cache = await import('./cache.js');
  expect(ctor).toHaveBeenCalledWith({ url: 'https://redis.example', token: 'read-only-token' });
  expect(cache.getRedisClient()).toBeNull();
  await cache.set('local', { a: 1 });
  await cache.setMany({ b: 2, c: 3 });
  expect(mockRedisClient.set).not.toHaveBeenCalled();
  expect(mockRedisClient.pipeline).not.toHaveBeenCalled();
  expect(await cache.get('remote')).toEqual({ from: 'redis' });
  expect(mockRedisClient.get).toHaveBeenCalledWith('remote');
  mockRedisClient.get.mockClear();
  expect(await cache.getFresh('remote')).toEqual({ from: 'redis' });
  expect(mockRedisClient.get).toHaveBeenCalledWith('remote');

  freshModules();
  const ctorMissing = jest.fn();
  jest.doMock('@upstash/redis', () => ({ Redis: ctorMissing }));
  delete process.env.KV_REST_API_READ_ONLY_TOKEN;
  const cacheWithoutToken = await import('./cache.js');
  expect(ctorMissing).not.toHaveBeenCalled();
  expect(cacheWithoutToken.getRedisClient()).toBeNull();
  await cacheWithoutToken.set('local', { a: 1 });
  expect(ctorMissing).not.toHaveBeenCalled();
});

test('test_9_sponsor_checker_answers', async () => {
  freshModules();
  silentConsole();
  const store = new Map<string, { data: any; savedAt: number }>();
  const cache = {
    get: jest.fn(async (key: string) => store.get(key)?.data),
    set: jest.fn(async (key: string, data: any) => { store.set(key, { data, savedAt: Date.now() }); }),
    setMany: jest.fn(async (entries: Record<string, any>) => {
      for (const [key, data] of Object.entries(entries)) store.set(key, { data, savedAt: Date.now() });
    }),
    has: jest.fn((key: string) => store.has(key)),
    load: jest.fn(),
    ageMs: jest.fn((key: string) => {
      const entry = store.get(key);
      return entry ? Date.now() - entry.savedAt : Infinity;
    }),
    getRedisClient: jest.fn().mockReturnValue(null),
  };
  jest.doMock('./cache.js', () => cache);
  const fetchSpy = jest.fn(async (url: any) => {
    const target = String(url);
    if (target.includes('register-of-licensed-sponsors-workers')) {
      return {
        ok: true,
        status: 200,
        text: async () => '<a href="https://assets.publishing.service.gov.uk/test.csv">CSV</a>',
      };
    }
    if (target.includes('assets.publishing.service.gov.uk/test.csv')) {
      return {
        ok: true,
        status: 200,
        text: async () => 'Organisation Name,Town/City,Type & Rating,Route\nAcme Ltd,Leeds,Worker (A rating),Skilled Worker\n',
      };
    }
    if (target.includes('res.licensed-sponsors-uk.com/history/')) {
      return { ok: true, status: 200, text: async () => '' };
    }
    return { ok: false, status: 404, text: async () => '' };
  });
  global.fetch = fetchSpy as unknown as typeof fetch;
  const handler = (await import('../api/sponsor-status.js')).default;
  const res = mockRes();
  await handler({ query: { companyName: 'Acme Ltd' }, headers: {} } as any, res as any);
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json.mock.calls[0][0]).toMatchObject({ companyName: 'Acme Ltd', status: 'Licensed' });
});
