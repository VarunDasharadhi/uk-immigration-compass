/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import modelsConfig from '../../data/news-models.json';
import { ModelError, askModel } from './models.js';
import { officialStart } from './officialStart.js';
import { cardIdFor, consumeRateLimitRetryAfterMs, processDocuments, runNews, unitTextHash } from './run.js';
import { findSame } from './same.js';
import { fetchUnits, listDocuments, splitRules } from './sources.js';
import * as cache from '../cache.js';
import { writeCard, writerReady } from './write.js';
import type { ProcessDeps } from './run.js';
import type {
  CardStore,
  ChangeUnit,
  NewsState,
  OfficialDoc,
  StoredCard,
} from './types.js';

jest.mock('../../data/news-models.json', () => ({
  __esModule: true,
  default: { freeWriters: [] as string[], freeCheckers: [] as string[], claudeWriter: true },
}));

jest.mock('./models.js', () => {
  const actual = jest.requireActual('./models.js');
  return { ...actual, askModel: jest.fn() };
});

jest.mock('./sources.js', () => {
  const actual = jest.requireActual('./sources.js');
  return { ...actual, listDocuments: jest.fn(), fetchUnits: jest.fn() };
});

jest.mock('./write.js', () => {
  const actual = jest.requireActual('./write.js');
  return { ...actual, writeCard: jest.fn(), writerReady: jest.fn() };
});

jest.mock('./same.js', () => {
  const actual = jest.requireActual('./same.js');
  return { ...actual, findSame: jest.fn() };
});

jest.mock('../cache.js', () => ({
  getFresh: jest.fn(),
  setStrict: jest.fn(),
  getRedisClient: jest.fn(),
}));

const originalEnv = { ...process.env };
const originalFetch = global.fetch;
const fixedNow = new Date('2026-12-23T12:00:00.000Z');

const listDocumentsMock = listDocuments as jest.Mock;
const fetchUnitsMock = fetchUnits as jest.Mock;
const writeCardMock = writeCard as jest.Mock;
const writerReadyMock = writerReady as jest.Mock;
const findSameMock = findSame as jest.Mock;
const askModelMock = askModel as jest.Mock;
const getFreshMock = cache.getFresh as jest.Mock;
const setStrictMock = cache.setStrict as jest.Mock;
const getRedisClientMock = cache.getRedisClient as jest.Mock;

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

function makeDoc(overrides: Partial<OfficialDoc> = {}): OfficialDoc {
  return {
    url: 'https://www.gov.uk/government/news/example-a',
    title: 'Example change A',
    description: 'Official summary of change A.',
    kind: 'news',
    published: '2026-01-01',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeUnit(doc: OfficialDoc, overrides: Partial<ChangeUnit> = {}): ChangeUnit {
  const heading = overrides.heading ?? doc.title;
  const slug = heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return {
    key: `${doc.url}#${slug}`,
    docUrl: doc.url,
    url: doc.url,
    docTitle: doc.title,
    kind: doc.kind,
    published: doc.published,
    updatedAt: doc.updatedAt,
    heading,
    description: doc.description,
    text: `Official text for ${heading}. It explains what changes for applicants.`,
    startText: '',
    ruleDates: [],
    ...overrides,
  };
}

function makeWriteResult(text = 'Checked point from the official text.') {
  return {
    draft: {
      headline: { text: 'Headline about the change', quote: text },
      whatChanges: [{ text, quote: text }],
      whoIsAffected: [],
      dates: [],
      category: 'Work' as const,
    },
    writer: 'claude-sonnet-5-6',
  };
}

function makeDeps(overrides: Partial<ProcessDeps> = {}): ProcessDeps {
  return {
    listDocuments: async () => [],
    fetchUnits: async doc => [makeUnit(doc)],
    writeCard: async () => null,
    findSame: async () => ({ result: 'new' }),
    writerReady: () => false,
    now: () => new Date(fixedNow),
    ...overrides,
  };
}

function makeSave() {
  const snapshots: { cards: StoredCard[]; checkedAt: string; state: NewsState }[] = [];
  const save = jest.fn(async (store: CardStore, state: NewsState) => {
    snapshots.push({
      cards: JSON.parse(JSON.stringify(store.cards)) as StoredCard[],
      checkedAt: store.checkedAt,
      state: JSON.parse(JSON.stringify(state)) as NewsState,
    });
  });
  return { save, snapshots };
}

function loadFixture(name: string) {
  const file = path.resolve(process.cwd(), 'services/news/fixtures', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as {
    page: {
      base_path: string;
      title: string;
      description: string;
      public_updated_at: string;
    };
    memorandum: { url: string; body: string };
    statement: { url: string; body: string };
  };
}

function fixtureDoc(name: string, published: string): OfficialDoc {
  const fixture = loadFixture(name);
  return {
    url: `https://www.gov.uk${fixture.page.base_path}`,
    title: fixture.page.title,
    description: fixture.page.description,
    kind: 'rules',
    published,
    updatedAt: fixture.page.public_updated_at,
  };
}

function fixtureUnits(name: string, published: string): { doc: OfficialDoc; units: ChangeUnit[] } {
  const fixture = loadFixture(name);
  const doc = fixtureDoc(name, published);
  const units = splitRules(
    doc,
    fixture.memorandum.url,
    fixture.memorandum.body,
    fixture.statement.body
  );
  return { doc, units };
}

test('test_1_rules_document_with_9_units_gives_9_cards_and_a_second_run_does_nothing', async () => {
  const { doc, units } = fixtureUnits('hc791', '2026-12-10');
  expect(units).toHaveLength(9);
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const save = jest.fn(async () => undefined);
  const findSameMock = jest.fn(async () => ({ result: 'new' as const }));
  const writeCardMock = jest.fn(async () => null);
  const fetchMock = jest.fn(async () => units);
  const deps = makeDeps({
    listDocuments: async () => [doc],
    fetchUnits: fetchMock,
    findSame: findSameMock,
    writeCard: writeCardMock,
    writerReady: () => false,
  });

  const first = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save,
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(first).toMatchObject({ added: 9, skipped: null });
  expect(store.cards).toHaveLength(9);

  findSameMock.mockClear();
  writeCardMock.mockClear();
  fetchMock.mockClear();
  const cardsBefore = JSON.stringify(store.cards);
  const stateBefore = JSON.stringify(state);

  const second = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save,
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(second).toEqual({ added: 0, merged: 0, written: 0, held: 0, skipped: null });
  expect(findSameMock).not.toHaveBeenCalled();
  expect(writeCardMock).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(JSON.stringify(store.cards)).toBe(cardsBefore);
  expect(JSON.stringify(state)).toBe(stateBefore);
});

test('test_2_news_story_about_existing_change_adds_source_and_rewrites_from_both', async () => {
  const docA = makeDoc({ url: 'https://www.gov.uk/government/news/a', published: '2026-01-01' });
  const docB = makeDoc({
    url: 'https://www.gov.uk/government/news/b',
    title: 'Follow-up story',
    published: '2026-02-01',
  });
  const docC = makeDoc({
    url: 'https://www.gov.uk/government/news/c',
    title: 'Student visa angle',
    description: 'Student route story.',
    published: '2026-03-01',
  });
  const unitA = makeUnit(docA, { text: 'The first official text explains the change for workers.' });
  const unitB = makeUnit(docB, { text: 'A newer official story confirms the same change.' });
  const unitC = makeUnit(docC, { text: 'A student visa story about the same change.' });
  const unitMap: Record<string, ChangeUnit[]> = {
    [docA.url]: [unitA],
    [docB.url]: [unitB],
    [docC.url]: [unitC],
  };
  const cardId = cardIdFor(unitA.key);

  const findSame = jest.fn(async (unit: ChangeUnit) => {
    if (unit.key === unitA.key) return { result: 'new' as const };
    return { result: 'same' as const, cardId };
  });
  const writeCard = jest.fn(async (units: ChangeUnit[]) => {
    const category: 'Student' | 'Work' = units[units.length - 1].docTitle.includes('Student')
      ? 'Student'
      : 'Work';
    return {
      draft: {
        headline: { text: 'Headline for the change', quote: units[0].text },
        whatChanges: [{ text: 'What changes in plain words.', quote: units[0].text }],
        whoIsAffected: [],
        dates: [],
        category,
      },
      writer: 'claude-sonnet-5-6',
    };
  });

  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const result = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [docA, docB, docC],
      fetchUnits: async doc => unitMap[doc.url] ?? [],
      writeCard,
      findSame,
      writerReady: () => true,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });

  expect(result).toMatchObject({ added: 1, merged: 2, skipped: null });
  expect(store.cards).toHaveLength(1);
  const card = store.cards[0];
  expect(card.id).toBe(cardId);
  expect(card.sources.map(source => source.unitKey)).toEqual([
    unitA.key,
    unitB.key,
    unitC.key,
  ]);
  const callB = writeCard.mock.calls.find(call => call[0].length === 2)?.[0] ?? [];
  expect(callB.map((unit: ChangeUnit) => unit.key)).toEqual([unitA.key, unitB.key]);
  expect(callB[0].text).toContain('first official text');
  expect(callB[1].text).toContain('newer official story');
  const lastCall = writeCard.mock.calls[writeCard.mock.calls.length - 1][0];
  expect(lastCall.map((unit: ChangeUnit) => unit.key)).toEqual([
    unitA.key,
    unitB.key,
    unitC.key,
  ]);
  expect(card.category).toBe('Student');
});

test('test_3_unsure_holds_unit_without_card_then_retries_and_adds_once', async () => {
  const doc = makeDoc();
  const unit = makeUnit(doc);
  let answer: 'unsure' | 'new' = 'unsure';
  const findSame = jest.fn(async () =>
    answer === 'unsure' ? { result: 'unsure' as const } : { result: 'new' as const }
  );
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  let currentNow = fixedNow;
  const deps = makeDeps({
    listDocuments: async () => [doc],
    fetchUnits: async () => [unit],
    findSame,
    writerReady: () => false,
    now: () => new Date(currentNow),
  });

  const first = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(first).toMatchObject({ added: 0, held: 1, skipped: null });
  expect(store.cards).toHaveLength(0);
  expect(state.units[unit.key]).toMatchObject({
    state: 'held',
    attempts: 1,
    cardId: null,
  });
  expect(state.docs[doc.url]).toBeUndefined();
  expect(state.units[unit.key].lastTried).toBe('2026-12-23');

  currentNow = new Date('2026-12-24T12:00:00.000Z');
  answer = 'new';
  const second = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(second).toMatchObject({ added: 1, held: 0, skipped: null });
  expect(store.cards).toHaveLength(1);
  expect(state.units[unit.key].state).not.toBe('held');
  expect(state.docs[doc.url]).toBe(doc.updatedAt);
  expect(findSame).toHaveBeenCalledTimes(2);

  const third = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(third).toMatchObject({ added: 0, skipped: null });
  expect(store.cards).toHaveLength(1);
  expect(findSame).toHaveBeenCalledTimes(2);
});

test('test_4_rate_limit_saves_done_work_and_next_run_finishes_without_duplicates', async () => {
  const doc = makeDoc();
  const units = [1, 2, 3].map(index =>
    makeUnit(doc, {
      heading: `Change ${index}`,
      key: `${doc.url}#change-${index}`,
      text: `Official text for change ${index} in the document.`,
    })
  );
  let limited = false;
  const findSame = jest.fn(async (unit: ChangeUnit) => {
    if (unit.key === units[1].key && !limited) {
      limited = true;
      throw new ModelError('rate-limit', 'rate-limit: 429', 1500);
    }
    return { result: 'new' as const };
  });
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const { save, snapshots } = makeSave();
  const deps = makeDeps({
    listDocuments: async () => [doc],
    fetchUnits: async () => units,
    findSame,
    writerReady: () => false,
  });

  const first = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save,
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(first).toMatchObject({ added: 1, skipped: 'rate-limit' });
  expect(store.cards).toHaveLength(1);
  expect(snapshots[snapshots.length - 1].cards).toHaveLength(1);
  expect(state.docs[doc.url]).toBeUndefined();
  expect(consumeRateLimitRetryAfterMs()).toBe(1500);

  const second = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save,
    deps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(second).toMatchObject({ added: 2, skipped: null });
  expect(store.cards).toHaveLength(3);
  expect(new Set(store.cards.map(card => card.id)).size).toBe(3);
  expect(state.docs[doc.url]).toBe(doc.updatedAt);
});

test('test_5_no_writer_shows_official_text_then_upgrades_and_sets_clears_needs_writing', async () => {
  const docA = makeDoc({ url: 'https://www.gov.uk/government/news/a', published: '2026-01-01' });
  const docB = makeDoc({
    url: 'https://www.gov.uk/government/news/b',
    title: 'Newer story',
    published: '2026-02-01',
  });
  const unitA = makeUnit(docA, {
    description: '',
    text: 'The first official text sets the fee at 100 pounds.',
  });
  const unitB = makeUnit(docB, { text: 'The newer official story confirms the fee change.' });
  const cardId = cardIdFor(unitA.key);
  const unitMap: Record<string, ChangeUnit[]> = {
    [docA.url]: [unitA],
    [docB.url]: [unitB],
  };
  let ready = false;
  const writeCard = jest.fn(async (units: ChangeUnit[]) => ({
    draft: {
      headline: { text: 'Fee change headline', quote: units[0].text },
      whatChanges: [
        {
          text:
            units.length > 1
              ? 'Updated point from both official sources.'
              : 'Checked point from official text.',
          quote: units[0].text,
        },
      ],
      whoIsAffected: [],
      dates: [],
      category: 'Work' as const,
    },
    writer: 'claude-sonnet-5-6',
  }));
  const findSame = jest.fn(async (unit: ChangeUnit) =>
    unit.key === unitA.key
      ? { result: 'new' as const }
      : { result: 'same' as const, cardId }
  );
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const deps = makeDeps({
    writerReady: () => ready,
    writeCard,
    findSame,
  });

  const firstDeps = {
    ...deps,
    listDocuments: async () => [docA],
    fetchUnits: async (doc: OfficialDoc) => unitMap[doc.url] ?? [],
  };
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: firstDeps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].writer).toBeNull();
  expect(store.cards[0].whatChanges).toEqual([]);
  expect(store.cards[0].officialText).toBe(
    'The first official text sets the fee at 100 pounds.'
  );
  expect(writeCard).not.toHaveBeenCalled();

  ready = true;
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: firstDeps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(store.cards[0].writer).toBe('claude-sonnet-5-6');
  expect(store.cards[0].whatChanges).toHaveLength(1);
  expect(store.cards[0].needsWriting).toBeUndefined();

  ready = false;
  const bothDeps = {
    ...deps,
    listDocuments: async () => [docA, docB],
    fetchUnits: async (doc: OfficialDoc) => unitMap[doc.url] ?? [],
  };
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: bothDeps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(store.cards[0].sources).toHaveLength(2);
  expect(store.cards[0].needsWriting).toBe(true);
  expect(store.cards[0].whatChanges[0].text).toBe('Checked point from official text.');

  ready = true;
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: bothDeps,
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(store.cards[0].needsWriting).toBeUndefined();
  expect(store.cards[0].whatChanges[0].text).toBe(
    'Updated point from both official sources.'
  );
  expect(store.cards[0].writer).toBe('claude-sonnet-5-6');
});

test('test_6_newer_budget_page_keeps_rules_start_and_rewrite_gets_both_texts_oldest_first', async () => {
  const { doc: rulesDoc, units: fixtureRuleUnits } = fixtureUnits('hc1333', '2025-10-14');
  const graduate = fixtureRuleUnits.find(unit => /Graduate route to 18 months/.test(unit.heading));
  expect(graduate).toBeDefined();
  const rulesUnit = graduate as ChangeUnit;
  expect(officialStart(rulesUnit)?.date).toBe('2027-01-01');

  const budgetDoc = makeDoc({
    url: 'https://www.gov.uk/government/publications/budget-2026-document',
    title: 'Budget 2026 document',
    description: '',
    kind: 'budget',
    published: '2026-10-28',
    updatedAt: '2026-10-28T00:00:00.000Z',
  });
  const budgetUnit = makeUnit(budgetDoc, {
    key: `${budgetDoc.url}#graduate-route`,
    heading: 'Graduate route changes in the Budget',
    text: 'The Budget page says the Graduate route will change for students from 1 January 2028.',
    startText: '',
  });
  const cardId = cardIdFor(rulesUnit.key);
  const unitMap: Record<string, ChangeUnit[]> = {
    [rulesDoc.url]: [rulesUnit],
    [budgetDoc.url]: [budgetUnit],
  };
  const writeCard = jest.fn(async (units: ChangeUnit[]) => {
    const starts = units
      .map(unit => officialStart(unit))
      .filter((date): date is NonNullable<typeof date> => date !== null);
    return {
      draft: {
        headline: { text: 'Graduate route changes', quote: units[0].text.slice(0, 40) },
        whatChanges: [
          { text: 'Graduate route rules and Budget text are combined.', quote: units[0].text.slice(0, 40) },
        ],
        whoIsAffected: [],
        dates: starts,
        category: 'Student' as const,
      },
      writer: 'claude-sonnet-5-6',
    };
  });
  const findSame = jest.fn(async (unit: ChangeUnit) =>
    unit.key === rulesUnit.key
      ? { result: 'new' as const }
      : { result: 'same' as const, cardId }
  );
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  let ready = false;
  const deps = makeDeps({
    fetchUnits: async (doc: OfficialDoc) => unitMap[doc.url] ?? [],
    writeCard,
    findSame,
    writerReady: () => ready,
  });

  await processDocuments({
    since: '2025-01-01',
    store,
    state,
    save: jest.fn(),
    deps: {
      ...deps,
      listDocuments: async () => [rulesDoc],
    },
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].dates.map(date => date.date)).toContain('2027-01-01');

  ready = true;
  writeCard.mockClear();
  await processDocuments({
    since: '2025-01-01',
    store,
    state,
    save: jest.fn(),
    deps: {
      ...deps,
      listDocuments: async () => [rulesDoc, budgetDoc],
    },
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].dates.map(date => date.date)).toContain('2027-01-01');
  const rewriteUnits = writeCard.mock.calls[writeCard.mock.calls.length - 1][0] as ChangeUnit[];
  expect(rewriteUnits.map(unit => unit.key)).toEqual([rulesUnit.key, budgetUnit.key]);
  expect(rewriteUnits[0].published).toBe('2025-10-14');
  expect(rewriteUnits[1].published).toBe('2026-10-28');
  expect(rewriteUnits[0].text).toContain('Graduate');
  expect(rewriteUnits[1].text).toContain('Budget page');
  expect(rewriteUnits.map(unit => unit.text).join(' ')).toContain('1 January 2028');
});

test('test_7_govuk_down_changes_nothing_and_one_failing_document_does_not_stop_others', async () => {
  const initialCheckedAt = '2026-01-01T00:00:00.000Z';
  const store: CardStore = { cards: [], checkedAt: initialCheckedAt };
  const state: NewsState = { units: {}, docs: { old: '2026-01-01T00:00:00.000Z' } };
  const save = jest.fn();
  const failedList = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save,
    deps: makeDeps({
      listDocuments: async () => {
        throw new Error('GOV.UK down');
      },
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(failedList).toEqual({ added: 0, merged: 0, written: 0, held: 0, skipped: 'govuk-error' });
  expect(store.checkedAt).toBe(initialCheckedAt);
  expect(state.docs).toEqual({ old: '2026-01-01T00:00:00.000Z' });
  expect(save).not.toHaveBeenCalled();

  const docA = makeDoc({ url: 'https://www.gov.uk/government/news/a', published: '2026-01-01' });
  const docB = makeDoc({ url: 'https://www.gov.uk/government/news/b', published: '2026-02-01' });
  const unitB = makeUnit(docB);
  const store2: CardStore = { cards: [], checkedAt: initialCheckedAt };
  const state2: NewsState = { units: {}, docs: {} };
  const fetchUnits = jest.fn(async (doc: OfficialDoc) => {
    if (doc.url === docA.url) throw new Error('document failed');
    return [unitB];
  });
  const partial = await processDocuments({
    since: '2025-12-23',
    store: store2,
    state: state2,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [docA, docB],
      fetchUnits,
      writerReady: () => false,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(partial).toMatchObject({ added: 1, skipped: null });
  expect(store2.checkedAt).toBe(fixedNow.toISOString());
  expect(store2.cards).toHaveLength(1);
  expect(state2.docs[docA.url]).toBeUndefined();
  expect(state2.docs[docB.url]).toBe(docB.updatedAt);
  expect(fetchUnits).toHaveBeenCalledTimes(2);
});

function defaultRunNewsCache(cards: StoredCard[] = []) {
  const redis = {
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    incrby: jest.fn(),
    expire: jest.fn().mockResolvedValue(1),
  };
  getFreshMock.mockReset().mockImplementation(async (key: string) => {
    if (key === 'news:cards:v1') return { cards, checkedAt: '' };
    if (key === 'news:state:v1') return { units: {}, docs: {} };
    return undefined;
  });
  setStrictMock.mockReset().mockResolvedValue(undefined);
  getRedisClientMock.mockReset().mockReturnValue(redis);
  listDocumentsMock.mockReset();
  fetchUnitsMock.mockReset();
  writeCardMock.mockReset();
  writerReadyMock.mockReset();
  findSameMock.mockReset();
  askModelMock.mockReset();
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  delete process.env.VERCEL_ENV;
  return redis;
}

test('test_11_spend_caps_stop_writing_and_counter_errors_prevent_calls', async () => {
  const doc = makeDoc();
  const unit = makeUnit(doc);

  let redis = defaultRunNewsCache();
  redis.incrby.mockImplementation(async (key: string) =>
    key.startsWith('news:write-calls:') ? 61 : 1
  );
  listDocumentsMock.mockResolvedValue([doc]);
  fetchUnitsMock.mockResolvedValue([unit]);
  writerReadyMock.mockReturnValue(true);
  findSameMock.mockResolvedValue({ result: 'new' });
  writeCardMock.mockResolvedValue(makeWriteResult());
  const capped = await runNews();
  expect(capped.skipped).toBe('cap');
  expect(writeCardMock).not.toHaveBeenCalled();
  const cardWrites = setStrictMock.mock.calls.filter(call => call[0] === 'news:cards:v1');
  expect(cardWrites.length).toBeGreaterThan(0);
  const savedCards = cardWrites[cardWrites.length - 1][1].cards as StoredCard[];
  expect(savedCards).toHaveLength(1);
  expect(savedCards[0].writer).toBeNull();

  redis = defaultRunNewsCache();
  redis.incrby.mockImplementation(async (key: string) =>
    key.startsWith('news:check-calls:') ? 601 : 1
  );
  listDocumentsMock.mockResolvedValue([doc]);
  fetchUnitsMock.mockResolvedValue([unit]);
  writerReadyMock.mockReturnValue(false);
  findSameMock.mockImplementation(async (_unit: ChangeUnit, _cards: StoredCard[], ask: any) => {
    await ask('claude-haiku-5-5', { system: 's', user: 'u', schema: {}, effort: 'low' });
    return { result: 'new' };
  });
  askModelMock.mockResolvedValue({ same_as: 'none' });
  const checkCapped = await runNews();
  expect(checkCapped.skipped).toBe('cap');
  expect(askModelMock).not.toHaveBeenCalled();

  redis = defaultRunNewsCache();
  redis.incrby.mockRejectedValue(new Error('counter down'));
  listDocumentsMock.mockResolvedValue([doc]);
  fetchUnitsMock.mockResolvedValue([unit]);
  writerReadyMock.mockReturnValue(false);
  findSameMock.mockImplementation(async (_unit: ChangeUnit, _cards: StoredCard[], ask: any) => {
    await ask('claude-haiku-5-5', { system: 's', user: 'u', schema: {}, effort: 'low' });
    return { result: 'new' };
  });
  askModelMock.mockResolvedValue({ same_as: 'none' });
  const checkCounterError = await runNews();
  expect(checkCounterError.skipped).toBe('cap');
  expect(askModelMock).not.toHaveBeenCalled();

  redis = defaultRunNewsCache();
  redis.incrby.mockRejectedValue(new Error('counter down'));
  listDocumentsMock.mockResolvedValue([doc]);
  fetchUnitsMock.mockResolvedValue([unit]);
  writerReadyMock.mockReturnValue(true);
  findSameMock.mockResolvedValue({ result: 'new' });
  writeCardMock.mockResolvedValue(makeWriteResult());
  const writeCounterError = await runNews();
  expect(writeCounterError.skipped).toBe('cap');
  expect(writeCardMock).not.toHaveBeenCalled();
});

test('test_7_free_calls_do_not_count_against_caps_and_a_free_rate_limit_does_not_stop_the_run', async () => {
  const config = modelsConfig as unknown as {
    freeWriters: string[];
    freeCheckers: string[];
    claudeWriter: boolean;
  };
  const QWEN = '@cf/qwen/qwen3.8-27b';
  const CF_GEMMA = '@cf/google/gemma-4-26b-a4b-it';
  config.freeWriters = [QWEN];
  config.freeCheckers = [CF_GEMMA];
  config.claudeWriter = true;
  try {
    let redis = defaultRunNewsCache();
    process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
    process.env.CLOUDFLARE_WORKERS_AI_TOKEN = 'test-token';
    const incrby = jest.fn(async () => 61);
    redis.incrby.mockImplementation(incrby);
    const doc = makeDoc();
    const unit = makeUnit(doc);
    listDocumentsMock.mockResolvedValue([doc]);
    fetchUnitsMock.mockResolvedValue([unit]);
    writerReadyMock.mockReturnValue(true);
    findSameMock.mockResolvedValue({ result: 'new' });
    askModelMock.mockResolvedValue({ ok: true });
    writeCardMock.mockImplementation(async (_units: ChangeUnit[], ask: any) => {
      await ask(QWEN, { system: 's', user: 'u', schema: {}, effort: 'low' });
      await ask(CF_GEMMA, { system: 's', user: 'u', schema: {}, effort: 'low' });
      return makeWriteResult();
    });
    const freeRun = await runNews();
    expect(freeRun.skipped).toBeNull();
    expect(freeRun.written).toBe(1);
    expect(askModelMock).toHaveBeenCalledTimes(2);
    expect(incrby).not.toHaveBeenCalled();

    redis = defaultRunNewsCache();
    process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
    process.env.CLOUDFLARE_WORKERS_AI_TOKEN = 'test-token';
    const limitedIncrby = jest.fn(async () => 1);
    redis.incrby.mockImplementation(limitedIncrby);
    listDocumentsMock.mockResolvedValue([doc]);
    fetchUnitsMock.mockResolvedValue([unit]);
    writerReadyMock.mockReturnValue(true);
    findSameMock.mockResolvedValue({ result: 'new' });
    askModelMock.mockRejectedValue(new ModelError('rate-limit', 'rate-limit: 429', 1000));
    writeCardMock.mockImplementation(async (_units: ChangeUnit[], ask: any) => {
      await ask(QWEN, { system: 's', user: 'u', schema: {}, effort: 'low' });
      return makeWriteResult();
    });
    const limitedRun = await runNews();
    expect(limitedRun.skipped).toBeNull();
    expect(limitedRun.added).toBe(1);
    expect(askModelMock).toHaveBeenCalledTimes(1);
    expect(limitedIncrby).not.toHaveBeenCalled();
  } finally {
    config.freeWriters = [];
    config.freeCheckers = [];
    config.claudeWriter = true;
  }
});

test('test_20_a_list_of_smaller_changes_is_never_sent_to_a_model', async () => {
  const { doc, units } = fixtureUnits('hc791', '2026-12-10');
  const minor = units.find(unit => unit.minor) as ChangeUnit;
  const writeCard = jest.fn(async () => makeWriteResult());
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const { save } = makeSave();
  const run = (unit: ChangeUnit, updatedAt: string) =>
    processDocuments({
      since: '2025-12-23',
      store,
      state,
      save,
      deps: makeDeps({
        listDocuments: async () => [{ ...doc, updatedAt }],
        fetchUnits: async () => [{ ...unit, updatedAt }],
        writeCard,
        writerReady: () => true,
      }),
      budget: { deadlineMs: 1_000_000, maxUnits: 100 },
    });

  await run(minor, doc.updatedAt);
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].title).toBe('Smaller rule changes of 10 December 2026 (HC 791)');
  expect(store.cards[0].whatChanges).toEqual([]);
  expect(state.units[minor.key].state).toBe('done');

  await run({ ...minor, text: 'Appendix Example: a new line' }, '2026-12-28T00:00:00.000Z');
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].officialText).toContain('Appendix Example: a new line');
  expect(writeCard).not.toHaveBeenCalled();
});

test('test_21_a_kept_title_survives_a_newer_page', async () => {
  const first = makeDoc();
  const newer = makeDoc({
    url: 'https://www.gov.uk/government/news/example-b',
    title: 'A newer headline',
    published: '2026-02-01',
    updatedAt: '2026-02-01T00:00:00.000Z',
  });
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const { save } = makeSave();
  const run = (docs: OfficialDoc[], same: string | null) =>
    processDocuments({
      since: '2025-12-23',
      store,
      state,
      save,
      deps: makeDeps({
        listDocuments: async () => docs,
        writeCard: async () => makeWriteResult(),
        writerReady: () => true,
        findSame: async () => (same ? { result: 'same', cardId: same } : { result: 'new' }),
      }),
      budget: { deadlineMs: 1_000_000, maxUnits: 100 },
    });
  await run([first], null);
  store.cards[0].title = 'Example Bill: the whole subject';
  store.cards[0].keepTitle = true;
  await run([first, newer], store.cards[0].id);
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].sources).toHaveLength(2);
  expect(store.cards[0].title).toBe('Example Bill: the whole subject');
});

test('test_f3_card_already_saved_before_state_is_reused_and_marked_done', async () => {
  const doc = makeDoc({ url: 'https://www.gov.uk/government/news/crash-card', published: '2026-12-01' });
  const unit = makeUnit(doc);
  const existingCard: StoredCard = {
    id: cardIdFor(unit.key),
    title: 'Already written card',
    category: 'Work',
    whatChanges: [{ text: 'A checked point.', quote: unit.text }],
    whoIsAffected: [],
    dates: [],
    sources: [
      {
        unitKey: unit.key,
        url: unit.url,
        title: unit.docTitle,
        kind: unit.kind,
        published: unit.published,
        ruleDates: [],
      },
    ],
    officialText: unit.text,
    writer: 'claude-sonnet-5-6',
    createdAt: fixedNow.toISOString(),
    updatedAt: fixedNow.toISOString(),
  };
  const store: CardStore = { cards: [existingCard], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const findSame = jest.fn(async () => ({ result: 'new' as const }));
  const writeCard = jest.fn(async () => makeWriteResult());
  const result = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [doc],
      fetchUnits: async () => [unit],
      findSame,
      writeCard,
      writerReady: () => true,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 100 },
  });
  expect(result).toMatchObject({ added: 0, written: 0, skipped: null });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].id).toBe(existingCard.id);
  expect(findSame).not.toHaveBeenCalled();
  expect(writeCard).not.toHaveBeenCalled();
  expect(state.units[unit.key]).toMatchObject({
    state: 'done',
    cardId: existingCard.id,
    textHash: unitTextHash(unit),
  });
});

test('test_f4_run_news_takes_and_releases_the_redis_lock', async () => {
  let redis = defaultRunNewsCache();
  listDocumentsMock.mockResolvedValue([]);
  const result = await runNews();
  expect(result.skipped).toBeNull();
  expect(redis.set).toHaveBeenCalledWith('news:run-lock', '1', { nx: true, ex: 300 });
  expect(redis.del).toHaveBeenCalledWith('news:run-lock');

  redis = defaultRunNewsCache();
  redis.set.mockResolvedValue(null);
  const locked = await runNews();
  expect(locked).toEqual({ added: 0, merged: 0, written: 0, held: 0, skipped: 'locked' });
  expect(getFreshMock).not.toHaveBeenCalled();
  expect(redis.del).not.toHaveBeenCalled();

  redis = defaultRunNewsCache();
  redis.set.mockRejectedValue(new Error('redis lock down'));
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const storage = await runNews();
  expect(storage.skipped).toBe('storage-error');
  expect(getFreshMock).not.toHaveBeenCalled();
  expect(redis.del).not.toHaveBeenCalled();
  errorSpy.mockRestore();

  redis = defaultRunNewsCache();
  getFreshMock.mockRejectedValue(new Error('store load down'));
  const loadSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const loadFailed = await runNews();
  expect(loadFailed.skipped).toBe('storage-error');
  expect(redis.del).toHaveBeenCalledWith('news:run-lock');
  loadSpy.mockRestore();
});

test('test_f5_model_call_time_limit_and_time_budget_before_counters', async () => {
  const redis = defaultRunNewsCache();
  const doc = makeDoc();
  const unit = makeUnit(doc);
  listDocumentsMock.mockResolvedValue([doc]);
  fetchUnitsMock.mockResolvedValue([unit]);
  writerReadyMock.mockReturnValue(false);
  askModelMock.mockResolvedValue({ same_as: 'none' });
  let nowMs = 1_800_000_000_000;
  const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
  try {
    const startedAt = new Date(nowMs - 180_000);
    findSameMock.mockImplementation(async (_unit: ChangeUnit, _cards: StoredCard[], ask: any) => {
      await ask('claude-haiku-5-5', { system: 's', user: 'u', schema: {}, effort: 'low' });
      nowMs += 100_000;
      await ask('claude-haiku-5-5', { system: 's', user: 'u', schema: {}, effort: 'low' });
      return { result: 'new' as const };
    });
    const result = await runNews({ startedAt });
    expect(result.skipped).toBe('time-budget');
    expect(askModelMock).toHaveBeenCalledTimes(1);
    const request = askModelMock.mock.calls[0][1];
    expect(request.timeoutMs).toBe(60_000);
    expect((redis.incrby as jest.Mock).mock.calls).toHaveLength(1);
    const stateSaves = setStrictMock.mock.calls.filter(call => call[0] === 'news:state:v1');
    const savedState = stateSaves[stateSaves.length - 1][1] as NewsState;
    expect(savedState.units[unit.key]).toBeUndefined();
  } finally {
    nowSpy.mockRestore();
  }
});

test('test_f5_new_work_stops_200_seconds_after_handler_start', async () => {
  const redis = defaultRunNewsCache();
  const doc = makeDoc();
  const unit = makeUnit(doc);
  listDocumentsMock.mockResolvedValue([doc]);
  fetchUnitsMock.mockResolvedValue([unit]);
  const result = await runNews({ startedAt: new Date(Date.now() - 250_000) });
  expect(result.skipped).toBe('time-budget');
  expect(fetchUnitsMock).not.toHaveBeenCalled();
  expect(findSameMock).not.toHaveBeenCalled();
  expect(redis.del).toHaveBeenCalledWith('news:run-lock');
});

test('test_f6_held_unit_retries_once_a_day_up_to_five_times_and_resets_on_change', async () => {
  const doc = makeDoc();
  const unit = makeUnit(doc);
  const findSame = jest.fn(async () => ({ result: 'unsure' as const }));
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  let currentNow = new Date('2026-12-23T12:00:00.000Z');
  const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  const deps = makeDeps({
    listDocuments: async () => [doc],
    fetchUnits: async () => [unit],
    findSame,
    writerReady: () => false,
    now: () => new Date(currentNow),
  });
  const run = () =>
    processDocuments({
      since: '2025-12-23',
      store,
      state,
      save: jest.fn(),
      deps,
      budget: { deadlineMs: 10_000_000, maxUnits: 100 },
    });

  await run();
  expect(findSame).toHaveBeenCalledTimes(1);
  expect(state.units[unit.key]).toMatchObject({
    state: 'held',
    attempts: 1,
    lastTried: '2026-12-23',
  });

  await run();
  expect(findSame).toHaveBeenCalledTimes(1);
  expect(state.units[unit.key].attempts).toBe(1);

  for (const day of ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']) {
    currentNow = new Date(`${day}T12:00:00.000Z`);
    await run();
  }
  expect(findSame).toHaveBeenCalledTimes(5);
  expect(state.units[unit.key]).toMatchObject({
    state: 'held',
    attempts: 5,
    lastTried: '2026-12-27',
  });
  expect(logSpy).toHaveBeenCalledTimes(1);
  expect(String(logSpy.mock.calls[0][0])).toContain(unit.key);
  expect(String(logSpy.mock.calls[0][0])).not.toContain(unit.text);

  currentNow = new Date('2026-12-28T12:00:00.000Z');
  await run();
  expect(findSame).toHaveBeenCalledTimes(5);

  currentNow = new Date('2026-12-29T12:00:00.000Z');
  const changedUnit = { ...unit, text: `${unit.text} revised wording` };
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: {
      ...deps,
      fetchUnits: async () => [changedUnit],
    },
    budget: { deadlineMs: 10_000_000, maxUnits: 100 },
  });
  expect(findSame).toHaveBeenCalledTimes(6);
  expect(state.units[unit.key]).toMatchObject({
    state: 'held',
    attempts: 1,
    lastTried: '2026-12-29',
  });
  logSpy.mockRestore();
});

test('test_f9_old_rules_are_kept_on_card_sources_when_a_unit_updates', async () => {
  const doc = makeDoc({
    url: 'https://www.gov.uk/government/publications/rules-old',
    kind: 'rules',
    published: '2026-12-10',
    updatedAt: '2026-12-10T00:00:00.000Z',
  });
  const unit = makeUnit(doc, {
    key: `${doc.url}#change`,
    heading: 'Change',
    url: doc.url,
    docTitle: 'Statement of changes: HC 1',
    kind: 'rules',
    text: 'The rule takes effect on 1 January 2027.',
    oldRules: { '2027-01-01': 'certificate' },
  });
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const writeCard = jest.fn(async () => makeWriteResult());
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [doc],
      fetchUnits: async () => [unit],
      writeCard,
      writerReady: () => true,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 100 },
  });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].sources[0].oldRules).toEqual({ '2027-01-01': 'certificate' });

  const newerDoc = { ...doc, updatedAt: '2026-12-11T00:00:00.000Z' };
  const changedUnit = {
    ...unit,
    updatedAt: newerDoc.updatedAt,
    text: 'The rule takes effect on 27 January 2027.',
    oldRules: { '2027-01-27': 'application' as const },
  };
  await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [newerDoc],
      fetchUnits: async () => [changedUnit],
      writeCard,
      writerReady: () => true,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 100 },
  });
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].sources[0].oldRules).toEqual({ '2027-01-27': 'application' });
});

function timeBudgetError() {
  return Object.assign(new Error('time-budget'), { kind: 'time-budget' });
}

function existingWrittenCard(unit: ChangeUnit): StoredCard {
  return {
    id: cardIdFor(unit.key),
    title: 'Already written card',
    category: 'Work',
    whatChanges: [{ text: 'Old checked point.', quote: unit.text }],
    whoIsAffected: [],
    dates: [],
    sources: [
      {
        unitKey: unit.key,
        url: unit.url,
        title: unit.docTitle,
        kind: unit.kind,
        published: unit.published,
        ruleDates: [],
      },
    ],
    officialText: unit.text,
    writer: 'claude-sonnet-5-6',
    createdAt: fixedNow.toISOString(),
    updatedAt: fixedNow.toISOString(),
  };
}

async function runMergedNewerPageCase(mode: 'before-writing' | 'write-time-budget' | 'writer-error') {
  const docA = makeDoc({ url: 'https://www.gov.uk/government/news/a', published: '2026-01-01' });
  const docB = makeDoc({
    url: 'https://www.gov.uk/government/news/b',
    title: 'Newer page about the same change',
    published: '2026-02-01',
    updatedAt: '2026-02-01T00:00:00.000Z',
  });
  const unitA = makeUnit(docA);
  const unitB = makeUnit(docB, { text: 'Newer official page text about the change.' });
  const store: CardStore = { cards: [existingWrittenCard(unitA)], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const cardId = store.cards[0].id;
  let calls = 0;
  const writeCard = jest.fn(async () => {
    calls += 1;
    if (calls === 1 && mode === 'write-time-budget') throw timeBudgetError();
    if (calls === 1 && mode === 'writer-error') throw new Error('writer failed');
    return makeWriteResult('Checked point from both pages.');
  });
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const deps = makeDeps({
      listDocuments: async () => [docB],
      fetchUnits: async () => [unitB],
      findSame: async () => ({ result: 'same' as const, cardId }),
      writeCard,
      writerReady: () => true,
    });
    const first = await processDocuments({
      since: '2025-12-23',
      store,
      state,
      save: jest.fn(),
      deps,
      budget: {
        deadlineMs: 10_000_000,
        maxUnits: 10_000,
        beforeWriting:
          mode === 'before-writing'
            ? async () => {
                throw timeBudgetError();
              }
            : undefined,
      },
    });
    expect(first.skipped).toBe(mode === 'writer-error' ? 'writer-error' : 'time-budget');
    expect(store.cards[0].needsWriting).toBe(true);
    expect(writeCard).toHaveBeenCalledTimes(mode === 'before-writing' ? 0 : 1);

    const second = await processDocuments({
      since: '2025-12-23',
      store,
      state,
      save: jest.fn(),
      deps,
      budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
    });
    expect(second.skipped).toBeNull();
    expect(store.cards[0].needsWriting).toBeUndefined();
    expect(store.cards[0].whatChanges[0].text).toBe('Checked point from both pages.');
    expect(writeCard).toHaveBeenLastCalledWith(expect.any(Array));
  } finally {
    errorSpy.mockRestore();
  }
}

test('test_g1_merged_page_saves_needs_writing_when_before_writing_times_out', async () => {
  await runMergedNewerPageCase('before-writing');
});

test('test_g1_merged_page_saves_needs_writing_when_write_call_times_out', async () => {
  await runMergedNewerPageCase('write-time-budget');
});

test('test_g1_merged_page_saves_needs_writing_when_writer_errors', async () => {
  await runMergedNewerPageCase('writer-error');
});

test('test_g2_held_attempts_reset_when_find_same_answers_same_or_new', async () => {
  const doc = makeDoc({ url: 'https://www.gov.uk/government/news/held', published: '2026-02-01' });
  const unit = makeUnit(doc);

  for (const answer of ['new', 'same'] as const) {
    const otherUnit = makeUnit(makeDoc({ url: 'https://www.gov.uk/government/news/other' }), {
      heading: 'Other change',
      key: 'https://www.gov.uk/government/news/other#other-change',
    });
    const existingCard = existingWrittenCard(otherUnit);
    const store: CardStore = { cards: answer === 'same' ? [existingCard] : [], checkedAt: '' };
    const state: NewsState = {
      units: {
        [unit.key]: {
          updatedAt: doc.updatedAt,
          state: 'held',
          cardId: null,
          attempts: 4,
          textHash: unitTextHash(unit),
        },
      },
      docs: {},
    };
    const writeCard = jest.fn(async () => null);
    const deps = makeDeps({
      listDocuments: async () => [doc],
      fetchUnits: async () => [unit],
      findSame: async () =>
        answer === 'same'
          ? { result: 'same' as const, cardId: existingCard.id }
          : { result: 'new' as const },
      writeCard,
      writerReady: () => true,
      now: () => new Date('2026-12-24T12:00:00.000Z'),
    });
    await processDocuments({
      since: '2025-12-23',
      store,
      state,
      save: jest.fn(),
      deps,
      budget: { deadlineMs: 10_000_000, maxUnits: 100 },
    });
    expect(writeCard).toHaveBeenCalledTimes(1);
    expect(state.units[unit.key].attempts).toBe(1);
  }
});

test('test_g5_old_news_page_without_a_date_in_the_window_is_skipped_before_find_same', async () => {
  const doc = makeDoc({
    url: 'https://www.gov.uk/government/news/old-story',
    published: '2024-01-05',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const unit = makeUnit(doc, { text: 'The fee stays at 100 pounds for applicants.' });
  const findSame = jest.fn(async () => ({ result: 'new' as const }));
  const writeCard = jest.fn(async () => makeWriteResult());
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const result = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [doc],
      fetchUnits: async () => [unit],
      findSame,
      writeCard,
      writerReady: () => true,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 100 },
  });
  expect(result).toMatchObject({ added: 0, written: 0, skipped: null });
  expect(findSame).not.toHaveBeenCalled();
  expect(writeCard).not.toHaveBeenCalled();
  expect(store.cards).toHaveLength(0);
});

test('test_g5_old_news_page_that_joins_an_existing_card_by_unit_key_still_updates', async () => {
  const doc = makeDoc({
    url: 'https://www.gov.uk/government/news/old-joining',
    published: '2024-01-05',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const unit = makeUnit(doc, { text: 'New official wording with no window date.' });
  const cardId = 'gov-existing-card';
  const existing: StoredCard = {
    id: cardId,
    title: 'Existing card',
    category: 'Work',
    whatChanges: [{ text: 'Old checked point.', quote: 'Old quote.' }],
    whoIsAffected: [],
    dates: [],
    sources: [
      {
        unitKey: unit.key,
        url: unit.url,
        title: unit.docTitle,
        kind: unit.kind,
        published: unit.published,
        ruleDates: [],
      },
      {
        unitKey: 'https://www.gov.uk/government/news/recent#change',
        url: 'https://www.gov.uk/government/news/recent',
        title: 'Recent page',
        kind: 'news',
        published: '2026-02-01',
        ruleDates: [],
      },
    ],
    officialText: 'Old text.',
    writer: 'claude-sonnet-5-6',
    createdAt: fixedNow.toISOString(),
    updatedAt: fixedNow.toISOString(),
  };
  const store: CardStore = { cards: [existing], checkedAt: '' };
  const state: NewsState = {
    units: {
      [unit.key]: {
        updatedAt: doc.updatedAt,
        state: 'done',
        cardId,
        attempts: 0,
        textHash: 'previous-hash',
      },
    },
    docs: {},
  };
  const findSame = jest.fn(async () => ({ result: 'new' as const }));
  const writeCard = jest.fn(async () => makeWriteResult('Updated point from the old page.'));
  const result = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: makeDeps({
      listDocuments: async () => [doc],
      fetchUnits: async () => [unit],
      findSame,
      writeCard,
      writerReady: () => true,
    }),
    budget: { deadlineMs: 10_000_000, maxUnits: 100 },
  });
  expect(result.skipped).toBeNull();
  expect(findSame).not.toHaveBeenCalled();
  expect(writeCard).toHaveBeenCalledTimes(1);
  expect(store.cards[0].whatChanges[0].text).toBe('Updated point from the old page.');
});
