import http from 'node:http';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const mockPaths = [
  './cache.js',
  './aiService.js',
  './news/run.js',
  './alerts.js',
  './companiesHouse.js',
  './news/feed.js',
  './sponsorDirectory.js',
  './industryMapRefresh.js',
  './rateLimit.js',
];

function freshModules() {
  jest.resetModules();
  for (const p of mockPaths) jest.dontMock(p);
}

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  res.type = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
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

function httpGet(port: number, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'GET' },
      res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: text }));
      }
    );
    req.on('error', reject);
    req.end();
  });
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

test('test_5_all_parliament_requests_failing_does_not_overwrite_stored_list', async () => {
  freshModules();
  silentConsole();
  const oldResult = {
    petitions: [
      {
        id: 'pet-old',
        title: 'Old petition',
        summary: 'Old summary',
        signatures: 123,
        status: 'Open',
        isActive: true,
      },
    ],
    sources: [],
    signatureHistory: [{ date: '2026-12-20', total: 123 }],
  };
  const store = new Map<string, any>([['petitions:v4', oldResult]]);
  const cache = {
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, data: any) => { store.set(key, data); }),
    setMany: jest.fn().mockResolvedValue(undefined),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn().mockReturnValue(Infinity),
    getFresh: jest.fn(async (key: string) => store.get(key)),
    getRedisClient: jest.fn().mockReturnValue(null),
  };
  jest.doMock('./cache.js', () => cache);
  global.fetch = jest.fn().mockRejectedValue(new Error('Parliament down')) as unknown as typeof fetch;

  const { refreshPetitions, getPetitions } = await import('./aiService.js');

  await expect(refreshPetitions()).rejects.toThrow('Parliament petitions request failed');
  expect(cache.set).not.toHaveBeenCalled();
  expect(store.get('petitions:v4')).toBe(oldResult);
  const served = await getPetitions();
  expect(served.signatureHistory[0].date).toBe('2026-12-20');
  expect(served.petitions[0].id).toBe('pet-old');
});

test('test_6_cron_records_only_fulfilled_not_skipped_steps_and_write_error_changes_nothing', async () => {
  freshModules();
  silentConsole();
  process.env.CRON_SECRET = 'test-secret';

  const refreshPetitions = jest.fn();
  const refreshSponsorRegister = jest.fn();
  const refreshAllHistoryBuckets = jest.fn();
  const runNews = jest.fn();
  const cacheGetFresh = jest.fn();
  const cacheSet = jest.fn();

  jest.doMock('./aiService.js', () => ({
    refreshPetitions,
    refreshSponsorRegister,
    refreshAllHistoryBuckets,
  }));
  jest.doMock('./news/run.js', () => ({ runNews }));
  jest.doMock('./cache.js', () => ({
    getFresh: cacheGetFresh,
    set: cacheSet,
    get: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn().mockReturnValue(null),
  }));

  const handler = (await import('../api/cron/refresh.js')).default;

  refreshPetitions.mockResolvedValue({});
  refreshSponsorRegister.mockRejectedValue(new Error('register down'));
  refreshAllHistoryBuckets.mockResolvedValue(undefined);
  runNews.mockResolvedValue({ added: 0, merged: 0, written: 0, held: 0, skipped: 'no-key' });
  cacheGetFresh.mockResolvedValue({ refreshSponsorRegister: '2026-01-01T00:00:00.000Z' });
  cacheSet.mockResolvedValue(undefined);

  const res = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, res as any);

  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({ ok: false, failed: ['refreshSponsorRegister', 'publishSponsorStore'] });
  expect(cacheGetFresh).toHaveBeenCalledWith('health:last-success:v1');
  expect(cacheSet).toHaveBeenCalledTimes(1);
  const [key, written] = cacheSet.mock.calls[0];
  expect(key).toBe('health:last-success:v1');
  expect(written.refreshSponsorRegister).toBe('2026-01-01T00:00:00.000Z');
  expect(typeof written.refreshPetitions).toBe('string');
  expect(typeof written.refreshAllHistoryBuckets).toBe('string');
  expect(written).not.toHaveProperty('news');

  refreshPetitions.mockClear().mockResolvedValue({});
  refreshSponsorRegister.mockClear().mockResolvedValue(undefined);
  refreshAllHistoryBuckets.mockClear().mockResolvedValue(undefined);
  runNews.mockClear().mockResolvedValue({ added: 1, merged: 0, written: 1, held: 0, skipped: null });
  cacheGetFresh.mockClear().mockResolvedValue({});
  cacheSet.mockClear().mockRejectedValue(new Error('redis write down'));

  const res2 = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, res2 as any);

  expect(res2.status).not.toHaveBeenCalledWith(500);
  expect(res2.json).toHaveBeenCalledWith({ ok: true, ts: expect.any(String) });
  expect(cacheSet).toHaveBeenCalledWith(
    'health:last-success:v1',
    expect.objectContaining({
      refreshPetitions: expect.any(String),
      refreshSponsorRegister: expect.any(String),
      refreshAllHistoryBuckets: expect.any(String),
      news: expect.any(String),
    })
  );
});

function lastSuccessMap(overrides: Record<string, string> = {}) {
  const now = Date.now();
  return {
    refreshPetitions: new Date(now - 60 * 60 * 1000).toISOString(),
    refreshSponsorRegister: new Date(now - 49 * 60 * 60 * 1000).toISOString(),
    news: new Date(now - 100 * 60 * 60 * 1000).toISOString(),
    publishSponsorStore: new Date(now - 60 * 60 * 1000).toISOString(),
    ...overrides,
  };
}

test('test_7_health_lists_stale_steps_on_both_api_health_and_server_js', async () => {
  freshModules();
  silentConsole();

  const cacheGetFresh = jest.fn();
  jest.doMock('./cache.js', () => ({
    getFresh: cacheGetFresh,
    get: jest.fn(),
    set: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn().mockReturnValue(null),
  }));

  const healthHandler = (await import('../api/health.js')).default;
  const staleData = lastSuccessMap();
  cacheGetFresh.mockResolvedValue(staleData);

  const staleRes = mockRes();
  await healthHandler({} as any, staleRes as any);
  expect(staleRes.status).toHaveBeenCalledWith(200);
  expect(staleRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  const staleBody = staleRes.json.mock.calls[0][0];
  expect(staleBody.status).toBe('stale');
  expect(staleBody.stale).toEqual(['refreshSponsorRegister', 'refreshAllHistoryBuckets']);
  expect(staleBody.lastSuccess).toEqual(staleData);
  expect(staleBody.ts).toEqual(expect.any(String));
  expect(staleBody.env).toEqual(expect.any(String));

  const freshData = lastSuccessMap({
    refreshSponsorRegister: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    refreshAllHistoryBuckets: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });
  cacheGetFresh.mockResolvedValue(freshData);
  const okRes = mockRes();
  await healthHandler({} as any, okRes as any);
  const okBody = okRes.json.mock.calls[0][0];
  expect(okBody.status).toBe('ok');
  expect(okBody.stale).toEqual([]);
  expect(okBody.lastSuccess.news).toBe(freshData.news);

  cacheGetFresh.mockRejectedValue(new Error('redis down'));
  const errorRes = mockRes();
  await healthHandler({} as any, errorRes as any);
  expect(errorRes.status).toHaveBeenCalledWith(200);
  expect(errorRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  const errorBody = errorRes.json.mock.calls[0][0];
  expect(errorBody.status).toBe('unknown');
  expect(errorBody.lastSuccess).toEqual({});
  expect(errorBody.stale).toEqual([
    'refreshPetitions',
    'refreshSponsorRegister',
    'refreshAllHistoryBuckets',
    'publishSponsorStore',
  ]);

  freshModules();
  silentConsole();
  const serverCacheGetFresh = jest.fn().mockResolvedValue(staleData);
  jest.doMock('./cache.js', () => ({
    getFresh: serverCacheGetFresh,
    get: jest.fn(),
    set: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn().mockReturnValue(null),
  }));
  jest.doMock('./aiService.js', () => ({
    initCache: jest.fn(),
    getUpdates: jest.fn(),
    getUpdatesArchive: jest.fn(),
    getPetitions: jest.fn(),
    checkSponsor: jest.fn(),
    getSponsorNews: jest.fn(),
    getRecentSponsorChanges: jest.fn(),
    ensureSponsorDataLoaded: jest.fn().mockResolvedValue(undefined),
    simplify: jest.fn(),
  }));
  jest.doMock('./alerts.js', () => ({
    confirmSubscriber: jest.fn(),
    unsubscribeByToken: jest.fn(),
    confirmationPage: jest.fn(),
    invalidTokenPage: jest.fn(),
    unsubscribePage: jest.fn(),
  }));
  jest.doMock('./companiesHouse.js', () => ({ lookupCompany: jest.fn() }));
  jest.doMock('./news/feed.js', () => ({ getFeed: jest.fn(), getArchive: jest.fn() }));
  jest.doMock('./sponsorDirectory.js', () => ({
    queryDirectory: jest.fn(),
    isValidIndustryId: jest.fn(),
  }));
  jest.doMock('./industryMapRefresh.js', () => ({
    applyStoredIndustryMap: jest.fn().mockResolvedValue(undefined),
  }));
  process.env.VERCEL = '1';

  const app = (await import('../server.js')).default;
  const started = await startApp(app);
  try {
    const response = await httpGet(started.port, '/api/health');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const body = JSON.parse(response.body);
    expect(body.status).toBe('stale');
    expect(body.stale).toEqual(['refreshSponsorRegister', 'refreshAllHistoryBuckets']);
    expect(body.lastSuccess).toEqual(staleData);
    expect(body.ts).toEqual(expect.any(String));
    expect(body.env).toEqual(expect.any(String));
  } finally {
    await started.close();
  }
});


test('test_8_register_refresh_rejects_for_cron_only_when_register_not_loaded', async () => {
  freshModules();
  silentConsole();
  const cache = {
    get: jest.fn().mockResolvedValue(undefined),
    getFresh: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue(undefined),
    setStrict: jest.fn().mockResolvedValue(undefined),
    setMany: jest.fn().mockResolvedValue(undefined),
    has: jest.fn().mockReturnValue(false),
    load: jest.fn(),
    ageMs: jest.fn().mockReturnValue(Infinity),
    getRedisClient: jest.fn().mockReturnValue(null),
  };
  jest.doMock('./cache.js', () => cache);
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    text: async () => '<html>no csv link here</html>',
  }) as unknown as typeof fetch;

  const { refreshSponsorRegister } = await import('./aiService.js');
  await expect(refreshSponsorRegister()).resolves.toBeUndefined();
  await expect(refreshSponsorRegister({ strict: true })).rejects.toThrow();

  global.fetch = jest.fn().mockRejectedValue(new Error('register down')) as unknown as typeof fetch;
  await expect(refreshSponsorRegister()).resolves.toBeUndefined();
  await expect(refreshSponsorRegister({ strict: true })).rejects.toThrow('register down');
});

test('test_9_history_refresh_rejects_for_cron_only_when_over_ten_percent_missing', async () => {
  freshModules();
  silentConsole();
  const cache = {
    get: jest.fn().mockResolvedValue(undefined),
    getFresh: jest.fn().mockResolvedValue(undefined),
    set: jest.fn().mockResolvedValue(undefined),
    setStrict: jest.fn().mockResolvedValue(undefined),
    setMany: jest.fn().mockResolvedValue(undefined),
    has: jest.fn().mockReturnValue(false),
    load: jest.fn(),
    ageMs: jest.fn().mockReturnValue(Infinity),
    getRedisClient: jest.fn().mockReturnValue(null),
  };
  jest.doMock('./cache.js', () => cache);
  global.fetch = jest.fn().mockRejectedValue(new Error('bucket down')) as unknown as typeof fetch;

  const { refreshAllHistoryBuckets } = await import('./aiService.js');
  await expect(refreshAllHistoryBuckets()).resolves.toBeUndefined();
  await expect(refreshAllHistoryBuckets({ strict: true })).rejects.toThrow();
});

test('test_10_cron_records_core_successes_before_running_explanations', async () => {
  freshModules();
  silentConsole();
  process.env.CRON_SECRET = 'test-secret';
  const events: string[] = [];
  const refreshPetitions = jest.fn(async () => {
    events.push('petitions');
    return {};
  });
  const refreshSponsorRegister = jest.fn(async () => {
    events.push('register');
  });
  const refreshAllHistoryBuckets = jest.fn(async () => {
    events.push('history');
  });
  const runNews = jest.fn(async () => {
    events.push('news');
    return { added: 1, merged: 0, written: 1, held: 0, skipped: null };
  });
  const cacheGetFresh = jest.fn().mockResolvedValue({});
  const cacheSet = jest.fn(async (_key: string, value: any) => {
    events.push(value && value.news ? 'store:all' : 'store:core');
  });

  jest.doMock('./aiService.js', () => ({
    refreshPetitions,
    refreshSponsorRegister,
    refreshAllHistoryBuckets,
  }));
  jest.doMock('./news/run.js', () => ({ runNews }));
  jest.doMock('./cache.js', () => ({
    getFresh: cacheGetFresh,
    set: cacheSet,
    setStrict: jest.fn(),
    get: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn().mockReturnValue(null),
  }));

  const handler = (await import('../api/cron/refresh.js')).default;
  const res = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, res as any);

  expect(res.status).not.toHaveBeenCalledWith(500);
  expect(refreshSponsorRegister).toHaveBeenCalledWith({ strict: true });
  expect(refreshAllHistoryBuckets).toHaveBeenCalledWith({ strict: true });
  expect(events.indexOf('news')).toBeGreaterThan(events.indexOf('store:core'));
  expect(events.indexOf('store:all')).toBeGreaterThan(events.indexOf('news'));
  const writes = cacheSet.mock.calls.map(call => call[1]);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(
    expect.objectContaining({
      refreshPetitions: expect.any(String),
      refreshSponsorRegister: expect.any(String),
      refreshAllHistoryBuckets: expect.any(String),
    })
  );
  expect(writes[0]).not.toHaveProperty('news');
  expect(writes[1]).toEqual(
    expect.objectContaining({
      refreshPetitions: expect.any(String),
      refreshSponsorRegister: expect.any(String),
      refreshAllHistoryBuckets: expect.any(String),
      news: expect.any(String),
    })
  );
});

test('test_11_petitions_fails_on_any_first_page_error_or_empty_final_list', async () => {
  freshModules();
  silentConsole();
  const oldResult = {
    petitions: [
      {
        id: 'pet-old',
        title: 'Old petition',
        summary: 'Old summary',
        signatures: 123,
        status: 'Open',
        isActive: true,
      },
    ],
    sources: [],
    signatureHistory: [{ date: '2026-12-20', total: 123 }],
  };
  const store = new Map<string, any>([['petitions:v4', oldResult]]);
  const cache = {
    get: jest.fn(async (key: string) => store.get(key)),
    getFresh: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, data: any) => { store.set(key, data); }),
    setStrict: jest.fn(async (key: string, data: any) => { store.set(key, data); }),
    setMany: jest.fn().mockResolvedValue(undefined),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn().mockReturnValue(Infinity),
    getRedisClient: jest.fn().mockReturnValue(null),
  };
  jest.doMock('./cache.js', () => cache);

  const attributes = (action: string) => ({
    action,
    signature_count: 10,
    state: 'open',
    background: '',
    debate_outcome_at: null,
    debate_scheduled_on: null,
    government_response_at: null,
    response_threshold_reached_at: null,
  });

  global.fetch = jest.fn(async (input: any) => {
    const url = String(input);
    if (url.includes('q=visa')) return { ok: false, status: 500, json: async () => ({}) };
    return {
      ok: true,
      json: async () => ({
        data: [{ id: 1, attributes: attributes('Visa reform petition') }],
        links: { next: null },
      }),
    };
  }) as unknown as typeof fetch;

  const { refreshPetitions, getPetitions } = await import('./aiService.js');
  await expect(refreshPetitions()).rejects.toThrow();
  expect(cache.set).not.toHaveBeenCalled();
  expect(store.get('petitions:v4')).toBe(oldResult);
  expect(await getPetitions()).toBe(oldResult);

  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      data: [{ id: 2, attributes: attributes('Unrelated petition about parks') }],
      links: { next: null },
    }),
  })) as unknown as typeof fetch;

  await expect(refreshPetitions()).rejects.toThrow();
  expect(cache.set).not.toHaveBeenCalled();
  expect(store.get('petitions:v4')).toBe(oldResult);
});
