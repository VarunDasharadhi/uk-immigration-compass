/** @jest-environment node */
jest.mock('../../data/news-seed.json', () => ({
  __esModule: true,
  default: { cards: [], checkedAt: '', state: { units: {}, docs: {} } },
}));

import * as cache from '../cache.js';
import { getFeed } from './feed.js';
import { CARDS_KEY, STATE_KEY, loadStore, saveStore } from './store.js';
import handler from '../../api/updates.js';
import type { StoredCard } from './types.js';

jest.mock('../cache.js', () => ({
  getFresh: jest.fn(),
  setStrict: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
  getRedisClient: jest.fn(),
}));

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const getFreshMock = cache.getFresh as jest.Mock;
const setStrictMock = cache.setStrict as jest.Mock;

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
  jest.clearAllMocks();
});

function makeCard(id = 'gov-card1'): StoredCard {
  return {
    id,
    title: 'A stored change',
    category: 'Work',
    whatChanges: [{ text: 'The rule changes.', quote: 'The rule changes.' }],
    whoIsAffected: [],
    dates: [],
    sources: [
      {
        unitKey: 'https://www.gov.uk/government/news/a#a',
        url: 'https://www.gov.uk/government/news/a',
        title: 'A news page',
        kind: 'news',
        published: '2026-12-20',
        ruleDates: [],
      },
    ],
    officialText: 'The rule changes.',
    writer: 'claude-sonnet-5-6',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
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

test('test_8_seed_redis_cards_errors_and_old_keys_untouched', async () => {
  // Empty Redis returns the seed.
  getFreshMock.mockResolvedValue(undefined);
  const seeded = await loadStore();
  expect(seeded).toEqual({ cards: [], checkedAt: '', state: { units: {}, docs: {} } });
  const seededFeed = await getFeed(new Date('2026-12-23T12:00:00.000Z'));
  expect(seededFeed).toEqual({ items: [], sources: [], checkedAt: '' });

  // Cards in Redis are served by the feed.
  const card = makeCard();
  getFreshMock.mockImplementation(async (key: string) => {
    if (key === CARDS_KEY) return { cards: [card], checkedAt: '2026-12-23T00:00:00.000Z' };
    if (key === STATE_KEY) return { units: {}, docs: {} };
    return undefined;
  });
  const feed = await getFeed(new Date('2026-12-23T12:00:00.000Z'));
  expect(feed.items.map(item => item.id)).toEqual([card.id]);
  expect(feed.checkedAt).toBe('2026-12-23T00:00:00.000Z');

  // Saving writes cards then state, using the new keys only.
  setStrictMock.mockResolvedValue(undefined);
  await saveStore({ cards: [card], checkedAt: feed.checkedAt ?? '' }, { units: {}, docs: {} });
  expect(setStrictMock.mock.calls.map(call => call[0])).toEqual([CARDS_KEY, STATE_KEY]);

  const cacheMock = cache as unknown as { del: jest.Mock; set: jest.Mock };
  const allTouchedKeys = [
    ...getFreshMock.mock.calls.map(call => String(call[0])),
    ...setStrictMock.mock.calls.map(call => String(call[0])),
    ...cacheMock.del.mock.calls.map(call => String(call[0])),
    ...cacheMock.set.mock.calls.map(call => String(call[0])),
  ];
  expect(allTouchedKeys.length).toBeGreaterThan(0);
  expect(allTouchedKeys.some(key => key.startsWith('updates'))).toBe(false);

  // A Redis error is a 500 with no-store, not an empty feed.
  getFreshMock.mockRejectedValue(new Error('redis down'));
  const res = mockRes();
  await handler({ method: 'GET', headers: {} } as any, res as any);
  expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(res.status).toHaveBeenCalledWith(500);
  expect(res.json).toHaveBeenCalledWith({
    error: 'We could not load the updates just now. Please try again shortly.',
  });
});
