/** @jest-environment node */
import { BACKUP_READ_CAP, readPageText, resetBackupReadCount } from './backup.js';
import { processDocuments } from './run.js';
import { fetchUnits } from './sources.js';
import type { ChangeUnit, OfficialDoc, StoredCard } from './types.js';

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

afterEach(() => {
  global.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  resetBackupReadCount();
  jest.restoreAllMocks();
});

function response(status: number, payload?: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

const LONG_TEXT = 'Official page text for the backup reader. '.repeat(12).trim();

function cardSource(unitKey: string, published: string, ruleDates: string[]) {
  return {
    unitKey,
    url: 'https://www.gov.uk/government/publications/old-rules',
    title: 'Old rules document',
    kind: 'rules' as const,
    published,
    ruleDates,
  };
}

function storedCard(
  id: string,
  published: string,
  ruleDates: string[],
  dates: StoredCard['dates']
): StoredCard {
  return {
    id,
    title: `Card ${id}`,
    category: 'General',
    whatChanges: [],
    whoIsAffected: [],
    dates,
    sources: [cardSource(`${id}#unit`, published, ruleDates)],
    officialText: 'Official text.',
    writer: null,
    createdAt: '2025-10-14T00:00:00.000Z',
    updatedAt: '2025-10-14T00:00:00.000Z',
  };
}

function rulesUnit(
  doc: OfficialDoc,
  heading: string,
  ruleDates: string[],
  text: string
): ChangeUnit {
  const slug = heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return {
    key: `${doc.url}#${slug}`,
    docUrl: doc.url,
    url: doc.url,
    docTitle: doc.title,
    kind: 'rules',
    published: doc.published,
    updatedAt: doc.updatedAt,
    heading,
    description: doc.description,
    text,
    startText: '',
    ruleDates,
  };
}

it('test_1_other_hosts_are_refused_with_no_call', async () => {
  const fetchMock = jest.fn();
  const env = { FIRECRAWL_API_KEYS: 'k1', APIFY_API_TOKEN: 'a1' };
  expect(
    await readPageText('https://example.com/page', {
      fetch: fetchMock as unknown as typeof fetch,
      env,
    })
  ).toBeNull();
  expect(
    await readPageText('http://www.gov.uk/page', {
      fetch: fetchMock as unknown as typeof fetch,
      env,
    })
  ).toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('test_2_used_up_key_moves_to_next_then_apify_then_null', async () => {
  const env = { FIRECRAWL_API_KEYS: 'k1,k2,k3,k4', APIFY_API_TOKEN: 'a1' };
  const calls: string[] = [];
  const fetchMock = jest.fn(async (input: any, init: any) => {
    const url = String(input);
    const auth = String(init?.headers?.Authorization ?? '');
    calls.push(auth);
    if (url === 'https://api.firecrawl.dev/v2/scrape') {
      if (auth === 'Bearer k1') return response(401);
      if (auth === 'Bearer k2') return response(200, { data: { markdown: LONG_TEXT } });
      return response(500);
    }
    if (url.startsWith('https://api.apify.com/')) return response(429);
    throw new Error(`Unexpected URL: ${url}`);
  }) as unknown as typeof fetch;

  await expect(
    readPageText('https://www.gov.uk/page', { fetch: fetchMock, env, counter: { count: 0 } })
  ).resolves.toBe(LONG_TEXT);
  expect(calls).toEqual(['Bearer k1', 'Bearer k2']);

  calls.length = 0;
  const failed = jest.fn(async (input: any, init: any) => {
    const url = String(input);
    const auth = String(init?.headers?.Authorization ?? '');
    calls.push(auth);
    if (url === 'https://api.firecrawl.dev/v2/scrape') return response(500);
    if (url.startsWith('https://api.apify.com/')) return response(429);
    throw new Error(`Unexpected URL: ${url}`);
  }) as unknown as typeof fetch;

  await expect(
    readPageText('https://www.gov.uk/page', { fetch: failed, env, counter: { count: 0 } })
  ).resolves.toBeNull();
  expect(calls).toEqual(['Bearer k1', 'Bearer k2', 'Bearer k3', 'Bearer a1']);
});

it('test_3_no_keys_means_no_call', async () => {
  const fetchMock = jest.fn();
  await expect(
    readPageText('https://www.gov.uk/page', {
      fetch: fetchMock as unknown as typeof fetch,
      env: {},
      counter: { count: 0 },
    })
  ).resolves.toBeNull();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('test_4_the_cap_stops_reads', async () => {
  const env = { FIRECRAWL_API_KEYS: 'k1' };
  const fetchMock = jest.fn(async () => response(200, { data: { markdown: LONG_TEXT } }));
  const deps = {
    fetch: fetchMock as unknown as typeof fetch,
    env,
    counter: { count: 0 },
  };
  for (let index = 0; index < BACKUP_READ_CAP; index += 1) {
    await expect(readPageText('https://www.gov.uk/page', deps)).resolves.toBe(LONG_TEXT);
  }
  await expect(readPageText('https://www.gov.uk/page', deps)).resolves.toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(BACKUP_READ_CAP);
});

it('test_5_fetch_units_uses_backup_only_when_api_has_no_text', async () => {
  resetBackupReadCount();
  process.env.FIRECRAWL_API_KEYS = 'backup-key';
  delete process.env.APIFY_API_TOKEN;
  const pdfUrl = 'https://assets.publishing.service.gov.uk/media/page.pdf';
  const doc: OfficialDoc = {
    url: 'https://www.gov.uk/government/news/empty-page',
    title: 'Official page title',
    description: 'Official page summary.',
    kind: 'news',
    published: '2026-05-06',
    updatedAt: '2026-05-06T10:00:00.000Z',
  };
  const backupCalls: { url: string; body: any }[] = [];
  global.fetch = jest.fn(async (input: any, init?: any) => {
    const url = String(input);
    if (url === 'https://www.gov.uk/api/content/government/news/empty-page') {
      return response(200, {
        details: {
          body: '',
          attachments: [{ attachment_type: 'file', title: 'Page PDF', url: pdfUrl }],
        },
      });
    }
    if (url === 'https://www.gov.uk/api/content/government/news/with-body') {
      return response(200, {
        details: { body: '<p>Official API body text.</p>', attachments: [] },
      });
    }
    if (url === 'https://api.firecrawl.dev/v2/scrape') {
      backupCalls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return response(200, { data: { markdown: LONG_TEXT } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as unknown as typeof fetch;

  const [unit] = await fetchUnits(doc);
  expect(unit.docTitle).toBe(doc.title);
  expect(unit.published).toBe(doc.published);
  expect(unit.url).toBe(doc.url);
  expect(unit.kind).toBe(doc.kind);
  expect(unit.text).toContain(LONG_TEXT);
  expect(backupCalls).toHaveLength(1);
  expect(backupCalls[0].body.url).toBe(pdfUrl);

  const withBody: OfficialDoc = {
    ...doc,
    url: 'https://www.gov.uk/government/news/with-body',
    title: 'Page with body',
  };
  const [bodyUnit] = await fetchUnits(withBody);
  expect(bodyUnit.text).toContain('Official API body text.');
  expect(backupCalls).toHaveLength(1);
});

it('test_6_old_rules_document_keeps_only_units_starting_on_or_after_since', async () => {
  const doc: OfficialDoc = {
    url: 'https://www.gov.uk/government/publications/old-rules',
    title: 'Statement of changes to the Immigration Rules: HC 1333',
    description: '',
    kind: 'rules',
    published: '2025-10-14',
    updatedAt: '2025-10-14T00:00:00.000Z',
  };
  const oldUnit = rulesUnit(
    doc,
    'Old change',
    ['2025-11-01'],
    'This change will come into force on 1 November 2025.'
  );
  const futureUnit = rulesUnit(
    doc,
    'Graduate route change',
    ['2027-01-01'],
    'This change will come into force on 1 January 2027.'
  );
  const findSame = jest.fn(async () => ({ result: 'new' as const }));
  const writeCard = jest.fn(async () => null);
  const store = { cards: [] as StoredCard[], checkedAt: '' };
  const state = { units: {}, docs: {} };

  const result = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: {
      listDocuments: async () => [doc],
      fetchUnits: async () => [oldUnit, futureUnit],
      findSame,
      writeCard,
      writerReady: () => false,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    },
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });

  expect(result).toMatchObject({ added: 1, skipped: null });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].sources.map(source => source.unitKey)).toEqual([futureUnit.key]);
  expect(findSame).toHaveBeenCalledTimes(1);
  expect(findSame).toHaveBeenCalledWith(futureUnit, expect.any(Array));
  expect(writeCard).not.toHaveBeenCalled();
});

it('test_7_card_with_old_source_and_future_start_stays', async () => {
  const futureCard = storedCard(
    'future-card',
    '2025-10-14',
    ['2025-10-14'],
    [
      {
        date: '2027-01-01',
        event: 'Change starts',
        kind: 'starts',
        quote: 'This change will come into force on 1 January 2027.',
      },
    ]
  );
  const futureRuleDateCard = storedCard(
    'future-rule-date-card',
    '2025-10-14',
    ['2025-10-14', '2027-01-01'],
    []
  );
  const oldCard = storedCard(
    'old-card',
    '2025-01-01',
    ['2025-01-01'],
    [
      {
        date: '2025-01-01',
        event: 'Change starts',
        kind: 'starts',
        quote: 'This change came into force on 1 January 2025.',
      },
    ]
  );
  const store = { cards: [futureCard, futureRuleDateCard, oldCard], checkedAt: '' };
  const state = { units: {}, docs: {} };

  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: {
      listDocuments: async () => [],
      fetchUnits: async () => [],
      findSame: async () => ({ result: 'new' }),
      writeCard: async () => null,
      writerReady: () => false,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    },
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });

  expect(store.cards.map(card => card.id)).toEqual([
    'future-card',
    'future-rule-date-card',
  ]);
});
