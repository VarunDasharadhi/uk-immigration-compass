/** @jest-environment node */
import * as cache from '../cache.js';
import { getArchive, getFeed } from './feed.js';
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

function makeCard(index: number, overrides: Partial<StoredCard> = {}): StoredCard {
  const day = String(index).padStart(2, '0');
  const published = `2026-12-${day}`;
  return {
    id: `gov-${index}`,
    title: `Change ${index}`,
    category: 'General',
    whatChanges: [{ text: 'A change happens.', quote: 'A change happens.' }],
    whoIsAffected: [],
    dates: [],
    sources: [
      {
        unitKey: `https://www.gov.uk/government/news/item-${index}#change-${index}`,
        url: `https://www.gov.uk/government/news/item-${index}`,
        title: `Page ${index}`,
        kind: 'news',
        published,
        ruleDates: [],
      },
    ],
    officialText: 'Official text.',
    writer: 'claude-sonnet-5-6',
    createdAt: `${published}T00:00:00.000Z`,
    updatedAt: `${published}T00:00:00.000Z`,
    ...overrides,
  };
}

test('test_9_feed_limits_sorts_sources_checked_at_and_status_by_date_without_writes', async () => {
  const cards: StoredCard[] = [];
  for (let i = 1; i <= 25; i += 1) cards.push(makeCard(i));
  // Put a rules card and a news card on the same newest day; rules must come first.
  cards[24] = makeCard(25, {
    id: 'gov-rules-newest',
    sources: [
      {
        unitKey: 'https://www.gov.uk/government/publications/hc#change',
        url: 'https://www.gov.uk/government/publications/hc',
        title: 'Rules page',
        kind: 'rules',
        published: '2026-12-25',
        ruleDates: [],
      },
    ],
    dates: [
      {
        date: '2027-03-26',
        event: 'Change starts',
        kind: 'starts',
        quote: 'The change starts on 26 March 2027.',
        unitKey: 'https://www.gov.uk/government/publications/hc#change',
      },
    ],
  });
  cards[23] = makeCard(24, {
    id: 'gov-news-newest',
    sources: [
      {
        unitKey: 'https://www.gov.uk/government/news/item-24#change-24',
        url: 'https://www.gov.uk/government/news/item-24',
        title: 'Page 24',
        kind: 'news',
        published: '2026-12-25',
        ruleDates: [],
      },
    ],
  });
  const payload = { units: {}, docs: {} };
  getFreshMock.mockImplementation(async (key: string) => {
    if (key === 'news:cards:v1') return { cards, checkedAt: '2026-12-23T09:00:00.000Z' };
    if (key === 'news:state:v1') return payload;
    return undefined;
  });

  const before = JSON.stringify(cards);
  const feed = await getFeed(new Date('2026-12-23T12:00:00.000Z'));
  expect(feed.items).toHaveLength(20);
  expect(feed.items[0].id).toBe('gov-rules-newest');
  expect(feed.items[1].id).toBe('gov-news-newest');
  expect(feed.sources.length).toBeLessThanOrEqual(12);
  const shownIds = new Set(feed.items.map(item => item.id));
  const shownUrls = new Set(
    cards
      .filter(card => shownIds.has(card.id))
      .flatMap(card => card.sources.map(source => source.url))
  );
  for (const source of feed.sources) {
    expect(source.web?.uri).toBeDefined();
    expect(shownUrls.has(source.web!.uri as string)).toBe(true);
  }
  expect(feed.sources.some(source => /item-[1-5]$/.test(source.web?.uri ?? ''))).toBe(false);
  expect(feed.checkedAt).toBe('2026-12-23T09:00:00.000Z');

  const passed = await getFeed(new Date('2026-12-23T12:00:00.000Z'));
  const active = await getFeed(new Date('2027-03-26T12:00:00.000Z'));
  expect(passed.items[0].status).toBe('Passed');
  expect(active.items[0].status).toBe('Active');
  expect(setStrictMock).not.toHaveBeenCalled();
  expect(JSON.stringify(cards)).toBe(before);

  const archive = await getArchive(new Date('2026-12-23T12:00:00.000Z'));
  expect(archive).toHaveLength(25);
  expect(archive[0].id).toBe('gov-rules-newest');
});
