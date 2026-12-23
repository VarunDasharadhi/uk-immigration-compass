/** News is paused: getUpdates() returns nothing, whatever is stored. */

const mockCacheGet = jest.fn();

jest.mock('./cache.js', () => ({
  get: (...args: any[]) => mockCacheGet(...args),
  set: jest.fn().mockResolvedValue(undefined),
  setMany: jest.fn().mockResolvedValue(undefined),
  has: jest.fn().mockReturnValue(false),
  load: jest.fn(),
  ageMs: jest.fn().mockReturnValue(Infinity),
  getRedisClient: jest.fn().mockReturnValue(null),
}));

describe('getUpdates while news is paused', () => {
  beforeEach(() => {
    jest.resetModules();
    mockCacheGet.mockReset();
  });

  it('returns no items even when the cache holds some', async () => {
    mockCacheGet.mockResolvedValue({ items: [{ id: 'news-1', title: 'A real update' }], sources: [] });

    const { getUpdates, getUpdatesArchive, getSponsorNews } = await import('./aiService.js');

    expect(await getUpdates()).toEqual({ items: [], sources: [] });
    expect(await getUpdatesArchive()).toEqual([]);
    expect(await getSponsorNews()).toEqual([]);
  });
});
