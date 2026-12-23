import http from 'http';

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

const NEWS_PAYLOAD = {
  results: [
    {
      title: 'Newest <title> & more',
      description: 'Keep exactly: "quotes" & symbols',
      link: '/government/news/newest',
      public_timestamp: '2026-12-20T10:00:00Z',
      content_store_document_type: 'news_story',
    },
    {
      title: 'UK suspends Eritrean visit visas in first-of-its-kind action',
      description: 'Home Office announcement on visit visas',
      link: '/government/news/eritrean-visit-visas',
      public_timestamp: '2026-12-15T10:00:00Z',
      content_store_document_type: 'news_story',
    },
    {
      title: 'Older item',
      description: 'Older summary',
      link: '/government/news/older',
      public_timestamp: '2026-12-10T10:00:00Z',
      content_store_document_type: 'press_release',
    },
    {
      title: '',
      description: 'Missing title',
      link: '/government/news/no-title',
      public_timestamp: '2026-12-19T10:00:00Z',
      content_store_document_type: 'news_story',
    },
    {
      title: 'Missing link',
      description: 'No link',
      link: '',
      public_timestamp: '2026-12-19T10:00:00Z',
      content_store_document_type: 'news_story',
    },
    {
      title: 'External link',
      description: 'Not a gov path',
      link: 'https://example.com/news',
      public_timestamp: '2026-12-19T10:00:00Z',
      content_store_document_type: 'news_story',
    },
    {
      title: 'Bad date',
      description: 'Unparseable',
      link: '/government/news/bad-date',
      public_timestamp: 'not-a-date',
      content_store_document_type: 'news_story',
    },
  ],
};

const RULES_PAYLOAD = {
  links: {
    documents: [
      { title: 'Rule one', base_path: '/rules/one', public_updated_at: '2026-01-01T00:00:00Z' },
      { title: 'Rule six', base_path: '/rules/six', public_updated_at: '2026-01-06T00:00:00Z' },
      { title: 'Rule three', base_path: '/rules/three', public_updated_at: '2026-01-03T00:00:00Z' },
      { title: 'Rule five', base_path: '/rules/five', public_updated_at: '2026-01-05T00:00:00Z' },
      { title: 'Rule two', base_path: '/rules/two', public_updated_at: '2026-01-02T00:00:00Z' },
      { title: 'Rule four', base_path: '/rules/four', public_updated_at: '2026-01-04T00:00:00Z' },
      { title: '', base_path: '/rules/no-title', public_updated_at: '2026-02-01T00:00:00Z' },
      { title: 'Bad path', base_path: 'https://example.com/rules', public_updated_at: '2026-02-01T00:00:00Z' },
      { title: 'Bad date', base_path: '/rules/bad-date', public_updated_at: 'soon' },
    ],
  },
};

function jsonResponse(payload: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => payload,
  };
}

function installGovFetch() {
  const calls: string[] = [];
  const fetchMock = jest.fn(async (input: any) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://www.gov.uk/api/search.json')) return jsonResponse(NEWS_PAYLOAD);
    if (
      url ===
      'https://www.gov.uk/api/content/government/collections/immigration-rules-statement-of-changes'
    ) {
      return jsonResponse(RULES_PAYLOAD);
    }
    throw new Error(`Unexpected URL: ${url}`);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, calls };
}

function mockRes() {
  const res: any = { headers: {} as Record<string, string> };
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn((key: string, value: string) => {
    res.headers[key] = value;
    return res;
  });
  return res;
}

function silentConsole() {
  return (['log', 'info', 'warn', 'error', 'debug'] as const).map(m =>
    jest.spyOn(console, m).mockImplementation(() => {})
  );
}

async function startServer(app: any): Promise<{ port: number; close: () => Promise<void> }> {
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
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end();
  });
}

const SERVER_MOCKS = [
  './aiService.js',
  './companiesHouse.js',
  './alerts.js',
  './sponsorDirectory.js',
  './industryMapRefresh.js',
];

async function loadServer(fetchImpl: any) {
  jest.resetModules();
  for (const path of SERVER_MOCKS) jest.dontMock(path);
  const ai = {
    initCache: jest.fn(),
    getUpdates: jest.fn(() => { throw new Error('AI should not be called'); }),
    getUpdatesArchive: jest.fn(),
    getPetitions: jest.fn(),
    checkSponsor: jest.fn(),
    getSponsorNews: jest.fn(),
    getRecentSponsorChanges: jest.fn(),
    ensureSponsorDataLoaded: jest.fn().mockResolvedValue(undefined),
    simplify: jest.fn(),
  };
  jest.doMock('./aiService.js', () => ai);
  jest.doMock('./companiesHouse.js', () => ({ lookupCompany: jest.fn() }));
  jest.doMock('./alerts.js', () => ({
    confirmSubscriber: jest.fn().mockResolvedValue(false),
    unsubscribeByToken: jest.fn().mockResolvedValue(false),
    confirmationPage: jest.fn(),
    invalidTokenPage: jest.fn(),
    unsubscribePage: jest.fn(),
  }));
  jest.doMock('./sponsorDirectory.js', () => ({
    queryDirectory: jest.fn(),
    isValidIndustryId: jest.fn().mockReturnValue(true),
  }));
  jest.doMock('./industryMapRefresh.js', () => ({
    applyStoredIndustryMap: jest.fn().mockResolvedValue(undefined),
  }));
  process.env.VERCEL = '1';
  global.fetch = fetchImpl as unknown as typeof fetch;
  const mod = await import('../server.js');
  return { app: mod.default, ai };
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
  for (const path of SERVER_MOCKS) jest.dontMock(path);
});

test('test_1_official_news_copied_unchanged_newest_first_and_bad_items_skipped', async () => {
  const { fetchMock, calls } = installGovFetch();
  jest.resetModules();
  const { fetchOfficialNews } = await import('./govuk.js');

  const result = await fetchOfficialNews();

  expect(fetchMock).toHaveBeenCalledTimes(2);
  const newsCall = calls.find(url => url.startsWith('https://www.gov.uk/api/search.json'));
  expect(newsCall).toBeDefined();
  const params = new URL(newsCall as string).searchParams;
  expect(params.getAll('filter_part_of_taxonomy_tree[]')).toEqual([
    '29480b00-dc4d-49a0-b48c-25dda8569325',
    'c64eb759-93ff-4bfd-86f2-16753fc1e062',
    '262e9ea7-90fc-4ac8-8aa7-fc294282a1d4',
    '08a8a69f-2825-4fe2-a4cf-c83458a5629e',
    'fa13521f-9285-45b0-bd65-4a472a8037e7',
  ]);
  expect(params.get('filter_content_purpose_supergroup')).toBe('news_and_communications');
  expect(params.get('reject_content_store_document_type')).toBe('case_study');
  expect(params.get('reject_organisations')).toBe('border-force');
  expect(params.get('order')).toBe('-public_timestamp');
  expect(params.get('count')).toBe('40');
  expect(params.getAll('fields[]')).toEqual([
    'title',
    'description',
    'link',
    'public_timestamp',
    'content_store_document_type',
  ]);
  expect(calls).toContain(
    'https://www.gov.uk/api/content/government/collections/immigration-rules-statement-of-changes'
  );

  expect(result.news).toEqual([
    {
      title: 'Newest <title> & more',
      summary: 'Keep exactly: "quotes" & symbols',
      date: '2026-12-20T10:00:00Z',
      url: 'https://www.gov.uk/government/news/newest',
      type: 'News story',
    },
    {
      title: 'UK suspends Eritrean visit visas in first-of-its-kind action',
      summary: 'Home Office announcement on visit visas',
      date: '2026-12-15T10:00:00Z',
      url: 'https://www.gov.uk/government/news/eritrean-visit-visas',
      type: 'News story',
    },
    {
      title: 'Older item',
      summary: 'Older summary',
      date: '2026-12-10T10:00:00Z',
      url: 'https://www.gov.uk/government/news/older',
      type: 'Press release',
    },
  ]);
  expect(result.rules.map(rule => rule.title)).toEqual([
    'Rule six',
    'Rule five',
    'Rule four',
    'Rule three',
    'Rule two',
  ]);
  expect(result.rules[0]).toEqual({
    title: 'Rule six',
    date: '2026-01-06T00:00:00Z',
    url: 'https://www.gov.uk/rules/six',
  });
  expect(Number.isNaN(Date.parse(result.checkedAt))).toBe(false);
});

test('test_2_route_returns_502_no_store_when_either_govuk_request_fails', async () => {
  silentConsole();
  jest.resetModules();
  const { default: handler } = await import('../api/updates.js');
  const errorMessage = 'We could not reach GOV.UK just now. Please try again shortly.';

  const failureCases: (() => any)[] = [
    () => jest.fn().mockRejectedValue(new Error('network down')),
    () => jest.fn().mockResolvedValue(jsonResponse({}, false, 503)),
    () => jest.fn().mockResolvedValue(jsonResponse({ results: 'not-an-array' })),
    () =>
      jest.fn(async (input: any) => {
        const url = String(input);
        if (url.startsWith('https://www.gov.uk/api/search.json')) {
          return jsonResponse({ results: [] });
        }
        return jsonResponse(RULES_PAYLOAD);
      }),
    () =>
      jest.fn(async (input: any) => {
        const url = String(input);
        if (url.startsWith('https://www.gov.uk/api/search.json')) {
          return jsonResponse(NEWS_PAYLOAD);
        }
        return jsonResponse({ links: { documents: [] } });
      }),
  ];

  for (const makeFetch of failureCases) {
    global.fetch = makeFetch() as unknown as typeof fetch;
    const res = mockRes();
    await handler({ method: 'GET', headers: {} } as any, res as any);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({ error: errorMessage });
  }

  const { fetchMock } = installGovFetch();
  const successRes = mockRes();
  await handler({ method: 'GET', headers: {} } as any, successRes as any);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(successRes.setHeader).toHaveBeenCalledWith(
    'Cache-Control',
    's-maxage=3600, stale-while-revalidate=3600'
  );
  expect(successRes.status).toHaveBeenCalledWith(200);
  expect(successRes.json.mock.calls[0][0].news).toHaveLength(3);
  expect(successRes.json.mock.calls[0][0].rules).toHaveLength(5);

  const rejectFetch = jest.fn().mockRejectedValue(new Error('GOV.UK unreachable'));
  const server = await loadServer(rejectFetch);
  const started = await startServer(server.app);
  try {
    const response = await httpGet(started.port, '/api/updates');
    expect(response.status).toBe(502);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(response.body)).toEqual({ error: errorMessage });
    expect(server.ai.getUpdates).not.toHaveBeenCalled();
  } finally {
    await started.close();
  }
});

test('test_3_updates_route_makes_no_ai_or_redis_call', async () => {
  silentConsole();
  jest.resetModules();
  const aiCalls = jest.fn();
  const redisCalls = jest.fn();
  const getFresh = jest.fn().mockResolvedValue(undefined);
  jest.doMock('./aiService.js', () => ({
    getUpdates: () => { aiCalls(); throw new Error('AI should not be called'); },
  }));
  jest.doMock('./cache.js', () => ({
    getFresh,
    get: () => { redisCalls(); throw new Error('Redis should not be called'); },
    set: () => { redisCalls(); throw new Error('Redis should not be called'); },
    getRedisClient: () => { redisCalls(); throw new Error('Redis should not be called'); },
  }));
  const { fetchMock, calls } = installGovFetch();
  const { default: handler } = await import('../api/updates.js');
  const res = mockRes();

  await handler({ method: 'GET', headers: {} } as any, res as any);

  expect(res.status).toHaveBeenCalledWith(200);
  expect(aiCalls).not.toHaveBeenCalled();
  expect(redisCalls).not.toHaveBeenCalled();
  expect(getFresh).toHaveBeenCalledWith('news:explained:v1');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(calls.every(url => url.startsWith('https://www.gov.uk/'))).toBe(true);

  jest.dontMock('./aiService.js');
  jest.dontMock('./cache.js');

  const server = await loadServer(fetchMock);
  const started = await startServer(server.app);
  try {
    const response = await httpGet(started.port, '/api/updates');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe(
      's-maxage=3600, stale-while-revalidate=3600'
    );
    const body = JSON.parse(response.body);
    expect(body.news).toHaveLength(3);
    expect(server.ai.getUpdates).not.toHaveBeenCalled();
    expect(calls.every(url => url.startsWith('https://www.gov.uk/'))).toBe(true);
  } finally {
    await started.close();
  }
});

test('test_12_home_office_eritrean_visit_visa_item_is_listed', async () => {
  installGovFetch();
  jest.resetModules();
  const { fetchOfficialNews } = await import('./govuk.js');

  const result = await fetchOfficialNews();

  expect(result.news.map(item => item.title)).toContain(
    'UK suspends Eritrean visit visas in first-of-its-kind action'
  );
});
