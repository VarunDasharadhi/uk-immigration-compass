const originalEnv = { ...process.env };
const originalFetch = global.fetch;

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res;
}

function silentConsole() {
  return (['log', 'warn', 'error'] as const).map(m =>
    jest.spyOn(console, m).mockImplementation(() => {})
  );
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
  jest.resetModules();
});

async function setup(overrides: {
  register?: jest.Mock;
  history?: jest.Mock;
  petitions?: jest.Mock;
  publish?: jest.Mock;
  warm?: jest.Mock;
  stamp?: jest.Mock;
  news?: jest.Mock;
} = {}) {
  jest.resetModules();
  const spies = silentConsole();
  process.env.CRON_SECRET = 'test-secret';
  const events: string[] = [];
  const refreshPetitions = overrides.petitions || jest.fn(async () => { events.push('petitions'); return {}; });
  const refreshSponsorRegister = overrides.register || jest.fn(async () => { events.push('register'); });
  const refreshAllHistoryBuckets = overrides.history || jest.fn(async () => { events.push('history'); });
  const publishSponsorStore = overrides.publish || jest.fn(async () => { events.push('publish'); return {}; });
  const warmSite = overrides.warm || jest.fn(async () => { events.push('warm'); });
  const getSponsorDataStamp = overrides.stamp || jest.fn(async () => null);
  const runNews = overrides.news || jest.fn(async () => { events.push('news'); return { skipped: null }; });
  const cacheSets: any[] = [];
  const cache = {
    getFresh: jest.fn(async () => ({})),
    set: jest.fn(async (key: string, value: any) => { cacheSets.push([key, value]); }),
    get: jest.fn(),
    setMany: jest.fn(),
    has: jest.fn(),
    load: jest.fn(),
    ageMs: jest.fn(),
    getRedisClient: jest.fn(),
  };
  jest.doMock('./aiService.js', () => ({ refreshPetitions, refreshSponsorRegister, refreshAllHistoryBuckets, getSponsorDataStamp }));
  jest.doMock('./publishSponsors.js', () => ({ publishSponsorStore, warmSite }));
  jest.doMock('./news/run.js', () => ({ runNews }));
  jest.doMock('./cache.js', () => cache);
  const handler = (await import('../api/cron/refresh.js')).default;
  return {
    handler,
    events,
    spies,
    refreshPetitions,
    refreshSponsorRegister,
    refreshAllHistoryBuckets,
    publishSponsorStore,
    warmSite,
    getSponsorDataStamp,
    runNews,
    cache,
    cacheSets,
  };
}

describe('cron sponsor store publishing', () => {
  it('12 publishes after register and history both succeed, records it, warms, then runs news', async () => {
    const s = await setup();
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: {} } as any, res as any);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(s.publishSponsorStore).toHaveBeenCalledTimes(1);
    expect(s.warmSite).toHaveBeenCalledTimes(1);
    expect(s.events.indexOf('publish')).toBeGreaterThan(s.events.indexOf('register'));
    expect(s.events.indexOf('publish')).toBeGreaterThan(s.events.indexOf('history'));
    expect(s.events.indexOf('warm')).toBeGreaterThan(s.events.indexOf('publish'));
    expect(s.events.indexOf('news')).toBeGreaterThan(s.events.indexOf('warm'));
    const written = s.cacheSets.map(call => call[1]);
    expect(written.some(w => w && w.publishSponsorStore)).toBe(true);
  });

  it('12 does not publish when either register or history fails, and reports publishSponsorStore failed', async () => {
    const history = jest.fn().mockRejectedValue(new Error('history down'));
    const s = await setup({ history });
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: {} } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(s.publishSponsorStore).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({
      ok: false,
      failed: ['refreshAllHistoryBuckets', 'publishSponsorStore'],
    });
    expect(s.warmSite).toHaveBeenCalledTimes(1);
  });

  it('12 records a null publish as neither a success nor a failure', async () => {
    const publish = jest.fn().mockResolvedValue(null);
    const s = await setup({ publish });
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: {} } as any, res as any);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ ok: true, ts: expect.any(String) });
    expect(s.publishSponsorStore).toHaveBeenCalledTimes(1);
    expect(s.warmSite).toHaveBeenCalledTimes(1);
    expect(s.runNews).toHaveBeenCalledTimes(1);
    const written = s.cacheSets.map(call => call[1]);
    expect(written.length).toBeGreaterThan(0);
    for (const record of written) {
      expect(record).not.toHaveProperty('publishSponsorStore');
    }
  });

  it('12 reports a publish failure without stopping warmSite or news', async () => {
    const publish = jest.fn().mockRejectedValue(new Error('publish down'));
    const s = await setup({ publish });
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: {} } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ ok: false, failed: ['publishSponsorStore'] });
    expect(s.warmSite).toHaveBeenCalledTimes(1);
    expect(s.runNews).toHaveBeenCalledTimes(1);
  });

  it('12 step=sponsors skips without work when the pointer was built today', async () => {
    const stamp = jest.fn().mockResolvedValue(new Date().toISOString());
    const s = await setup({ stamp });
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: { step: 'sponsors' } } as any, res as any);
    expect(res.json).toHaveBeenCalledWith({ ok: true, skipped: 'already prepared today' });
    expect(s.refreshSponsorRegister).not.toHaveBeenCalled();
    expect(s.refreshAllHistoryBuckets).not.toHaveBeenCalled();
    expect(s.publishSponsorStore).not.toHaveBeenCalled();
    expect(s.warmSite).not.toHaveBeenCalled();
    expect(s.refreshPetitions).not.toHaveBeenCalled();
    expect(s.runNews).not.toHaveBeenCalled();
    expect(s.cache.getFresh).not.toHaveBeenCalled();
  });

  it('12 step=sponsors runs only register, history, publish and warm when built before today', async () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const stamp = jest.fn().mockResolvedValue(yesterday);
    const s = await setup({ stamp });
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: { step: 'sponsors' } } as any, res as any);
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(s.refreshSponsorRegister).toHaveBeenCalledTimes(1);
    expect(s.refreshAllHistoryBuckets).toHaveBeenCalledTimes(1);
    expect(s.publishSponsorStore).toHaveBeenCalledTimes(1);
    expect(s.warmSite).toHaveBeenCalledTimes(1);
    expect(s.refreshPetitions).not.toHaveBeenCalled();
    expect(s.runNews).not.toHaveBeenCalled();
    const written = s.cacheSets.map(call => call[1]);
    expect(written.some(w => w && w.publishSponsorStore)).toBe(true);
  });

  it('12 the main path keeps failed order petitions, register, history, publish', async () => {
    const petitions = jest.fn().mockRejectedValue(new Error('petitions down'));
    const register = jest.fn().mockRejectedValue(new Error('register down'));
    const history = jest.fn().mockRejectedValue(new Error('history down'));
    const s = await setup({ petitions, register, history });
    const res = mockRes();
    await s.handler({ headers: { authorization: 'Bearer test-secret' }, query: {} } as any, res as any);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      ok: false,
      failed: ['refreshPetitions', 'refreshSponsorRegister', 'refreshAllHistoryBuckets', 'publishSponsorStore'],
    });
    expect(s.warmSite).toHaveBeenCalledTimes(1);
  });
});
