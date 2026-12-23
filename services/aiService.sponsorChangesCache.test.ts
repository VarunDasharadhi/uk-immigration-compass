// The sidebar's "recently added and removed" summary is cached in the shared
// Redis instance, so a cold instance reads it in one call instead of walking
// every history bucket. These tests prove the shared cache short-circuits that
// scan and that Redis failures never break the response.
const mockCacheGet = jest.fn();
const mockRedis = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
};

jest.mock('./cache.js', () => ({
  get: (...args: any[]) => mockCacheGet(...args),
  set: jest.fn().mockResolvedValue(undefined),
  setMany: jest.fn().mockResolvedValue(undefined),
  has: jest.fn().mockReturnValue(false),
  load: jest.fn(),
  ageMs: jest.fn().mockReturnValue(Infinity),
  getRedisClient: jest.fn(() => mockRedis),
}));

const EMPTY_SUMMARY = { date: '', addedTotal: 0, removedTotal: 0, items: [] };

describe('getRecentSponsorMovements shared cache', () => {
  let mod: typeof import('./aiService');
  let originalFetch: typeof global.fetch;

  beforeEach(async () => {
    originalFetch = global.fetch;
    global.fetch = jest.fn().mockRejectedValue(new Error('no network in tests')) as unknown as typeof fetch;
    jest.resetModules();
    jest.clearAllMocks();
    mockCacheGet.mockReset().mockImplementation(async (key: string) =>
      key === 'history-buckets-primed-at' ? Date.now() : undefined
    );
    mockRedis.get.mockReset().mockResolvedValue(null);
    mockRedis.set.mockReset().mockResolvedValue('OK');
    mockRedis.del.mockReset().mockResolvedValue(1);
    mod = await import('./aiService');
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns the shared cached summary without scanning any history bucket', async () => {
    const cached = {
      date: '2026-09-10',
      addedTotal: 2,
      removedTotal: 1,
      items: [
        { company: 'Acme Ltd', town: 'Leeds', type: 'added' as const, date: '2026-09-10' },
        { company: 'Old Ltd', town: 'Hull', type: 'removed' as const, date: '2026-09-10' },
      ],
    };
    mockRedis.get.mockResolvedValue(JSON.stringify(cached));

    const result = await mod.getRecentSponsorMovements();

    expect(result).toEqual(cached);
    expect(mockRedis.get).toHaveBeenCalledWith('sponsor-recent-changes:v2');
    expect(mockCacheGet).not.toHaveBeenCalled();
  });

  it('accepts an auto-deserialized object from upstash, not just a string', async () => {
    const cached = {
      date: '2026-09-11',
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Obj Ltd', town: 'Bath', type: 'added' as const, date: '2026-09-11' }],
    };
    mockRedis.get.mockResolvedValue(cached);

    const result = await mod.getRecentSponsorMovements();

    expect(result).toEqual(cached);
    expect(mockCacheGet).not.toHaveBeenCalled();
  });

  it('never writes or memoises an empty summary, so a failed register load heals', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(mod.getRecentSponsorMovements()).resolves.toEqual(EMPTY_SUMMARY);
    await mod.getRecentSponsorMovements();

    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(mockRedis.get).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
  });

  it('getRecentSponsorChanges still returns just the items', async () => {
    const items = [{ company: 'Items Ltd', town: 'York', type: 'removed' as const, date: '2026-09-10' }];
    mockRedis.get.mockResolvedValue({ date: '2026-09-10', addedTotal: 0, removedTotal: 1, items });

    await expect(mod.getRecentSponsorChanges()).resolves.toEqual(items);
  });

  it('still returns an empty summary rather than throwing when Redis read and write both fail', async () => {
    mockRedis.get.mockRejectedValue(new Error('redis read down'));
    mockRedis.set.mockRejectedValue(new Error('redis write down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(mod.getRecentSponsorMovements()).resolves.toEqual(EMPTY_SUMMARY);

    errorSpy.mockRestore();
  });

  it('still returns an empty summary when Redis is unavailable', async () => {
    const cache = await import('./cache');
    (cache.getRedisClient as jest.Mock).mockReturnValue(null);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await mod.getRecentSponsorMovements();

    expect(result).toEqual(EMPTY_SUMMARY);
    expect(mockRedis.set).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
