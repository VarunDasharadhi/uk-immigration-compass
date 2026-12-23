/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import { toNewsItem } from './card.js';
import { ModelError } from './models.js';
import { officialStart } from './officialStart.js';
import { SAME_PROMPT } from './prompts.js';
import { candidatesFor, findSame } from './same.js';
import { splitRules, wholePage } from './sources.js';
import type { ChangeUnit, OfficialDoc, StoredCard } from './types.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const GROQ_KEY = 'test-groq-key';

function useKey() {
  process.env.GROQ_API_KEY = GROQ_KEY;
}

function simpleUnit(overrides: Partial<ChangeUnit> = {}): ChangeUnit {
  return {
    key: 'https://www.gov.uk/government/news/new-change#new-change',
    docUrl: 'https://www.gov.uk/government/news/new-change',
    url: 'https://www.gov.uk/government/news/new-change',
    docTitle: 'New change',
    kind: 'news',
    published: '2026-12-10',
    updatedAt: '2026-12-10T00:00:00.000Z',
    heading: 'New change',
    description: '',
    text: 'The Skilled Worker settlement rules change how workers qualify for settlement in the UK.',
    startText: '',
    ruleDates: [],
    ...overrides,
  };
}

function makeCard(id: string, overrides: Partial<StoredCard> = {}): StoredCard {
  return {
    id,
    title: 'Skilled Worker settlement changes',
    category: 'Work',
    whatChanges: [
      {
        text: 'Skilled Worker settlement rules change how workers qualify.',
        quote: 'The Skilled Worker settlement rules change how workers qualify for settlement in the UK.',
      },
    ],
    whoIsAffected: [],
    dates: [],
    sources: [
      {
        unitKey: 'https://www.gov.uk/government/publications/other#settlement',
        url: 'https://www.gov.uk/government/publications/other',
        title: 'Statement of changes to the Immigration Rules: HC 1',
        kind: 'rules',
        published: '2026-01-01',
        ruleDates: [],
      },
    ],
    officialText: 'The Skilled Worker settlement rules change how workers qualify for settlement in the UK.',
    writer: 'model',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function askResult(value: unknown, fail = false) {
  return jest.fn().mockImplementation(async () => {
    if (fail) throw value;
    return value;
  });
}

interface Fixture {
  page: {
    base_path: string;
    title: string;
    description: string;
    public_updated_at: string;
  };
  memorandum: { url: string; body: string };
  statement: { url: string; body: string };
}

function fixtureUnits(name: string, published: string): ChangeUnit[] {
  const file = path.resolve(process.cwd(), 'services/news/fixtures', `${name}.json`);
  const fixture = JSON.parse(fs.readFileSync(file, 'utf8')) as Fixture;
  const doc: OfficialDoc = {
    url: `https://www.gov.uk${fixture.page.base_path}`,
    title: fixture.page.title,
    description: fixture.page.description,
    kind: 'rules',
    published,
    updatedAt: fixture.page.public_updated_at,
  };
  return splitRules(
    doc,
    fixture.memorandum.url,
    fixture.memorandum.body,
    fixture.statement.body
  );
}

function titleUnit(title: string, index: number): ChangeUnit {
  const doc: OfficialDoc = {
    url: `https://www.gov.uk/government/news/old-title-${index}`,
    title,
    description: '',
    kind: 'news',
    published: '2026-06-01',
    updatedAt: `2026-06-0${(index % 9) + 1}T00:00:00.000Z`,
  };
  return wholePage(doc, `<p>${title}</p>`)[0];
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

test('test_7_find_same_replies_and_rules_from_same_document', async () => {
  useKey();
  const unit = simpleUnit();
  const cardOne = makeCard('card-1');
  const cardTwo = makeCard('card-2', { title: 'Skilled Worker settlement update' });

  const noShared = simpleUnit({
    heading: 'Polar bear protection',
    docTitle: 'Polar bear protection',
    text: 'Glaciers are cold formations of ice in remote mountains and valleys.',
  });
  const noCall = jest.fn();
  await expect(
    findSame(noShared, [makeCard('unrelated')], noCall as unknown as typeof import('./models.js').askModel)
  ).resolves.toEqual({ result: 'new' });
  expect(noCall).not.toHaveBeenCalled();

  await expect(
    findSame(unit, [cardOne], askResult(null) as unknown as typeof import('./models.js').askModel)
  ).resolves.toEqual({ result: 'unsure' });
  await expect(
    findSame(
      unit,
      [cardOne],
      askResult({ same_as: 'not-a-card', reason: 'wrong' }) as unknown as typeof import('./models.js').askModel
    )
  ).resolves.toEqual({ result: 'unsure' });

  const disagreeAsk = jest
    .fn()
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'first' })
    .mockResolvedValueOnce({ same_as: 'card-2', reason: 'second' });
  await expect(
    findSame(unit, [cardOne, cardTwo], disagreeAsk as unknown as typeof import('./models.js').askModel)
  ).resolves.toEqual({ result: 'unsure' });

  const agreeAsk = jest
    .fn()
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'first' })
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'second' });
  await expect(
    findSame(unit, [cardOne, cardTwo], agreeAsk as unknown as typeof import('./models.js').askModel)
  ).resolves.toEqual({ result: 'same', cardId: 'card-1' });
  expect(agreeAsk.mock.calls.map(call => call[0])).toEqual([
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
  ]);
  expect(agreeAsk.mock.calls[0][1]).toMatchObject({ system: SAME_PROMPT, effort: 'low' });
  expect(agreeAsk.mock.calls[1][1]).toMatchObject({ system: SAME_PROMPT, effort: 'low' });

  const hc791 = fixtureUnits('hc791', '2026-12-10');
  const rulesUnit = hc791.find(candidate =>
    /Skilled Worker: phased approach to implementation of Earned Settlement/.test(candidate.heading)
  ) as ChangeUnit;
  const ownCard = makeCard('own-card', {
    title: 'Earned Settlement changes for Skilled Workers',
    sources: [
      {
        unitKey: rulesUnit.key,
        url: rulesUnit.url,
        title: rulesUnit.docTitle,
        kind: 'rules',
        published: rulesUnit.published,
        ruleDates: rulesUnit.ruleDates,
      },
    ],
  });
  const otherCard = makeCard('other-card', {
    title: 'Skilled Worker Earned Settlement implementation',
  });
  expect(candidatesFor(rulesUnit, [ownCard, otherCard]).map(card => card.id)).toEqual([
    'other-card',
  ]);
  const sameOtherAsk = jest
    .fn()
    .mockResolvedValue({ same_as: 'other-card', reason: 'same change' });
  await expect(
    findSame(rulesUnit, [ownCard, otherCard], sameOtherAsk as unknown as typeof import('./models.js').askModel)
  ).resolves.toEqual({ result: 'same', cardId: 'other-card' });
  expect(String(sameOtherAsk.mock.calls[0][1].user)).not.toContain('own-card');

  delete process.env.GROQ_API_KEY;
  const missingAsk = jest.fn();
  const error = await findSame(unit, [cardOne], missingAsk as unknown as typeof import('./models.js').askModel).catch(
    caught => caught as ModelError
  );
  expect(error).toBeInstanceOf(ModelError);
  expect((error as ModelError).kind).toBe('fatal');
  expect((error as ModelError).message).toBe('fatal: missing API key');
  expect(missingAsk).not.toHaveBeenCalled();
});

test('test_8_nine_old_titles_match_two_cards_in_every_category', async () => {
  useKey();
  const hc1691 = fixtureUnits('hc1691', '2026-03-05');
  const englishUnit = hc1691.find(candidate => candidate.heading === 'Change to English language requirements') as ChangeUnit;
  const hc1333 = fixtureUnits('hc1333', '2025-10-14');
  const graduateUnit = hc1333.find(candidate => /Graduate route to 18 months/.test(candidate.heading)) as ChangeUnit;

  const seedCard = (id: string, unit: ChangeUnit, category: StoredCard['category']): StoredCard => {
    const start = officialStart(unit);
    expect(start).not.toBeNull();
    return {
      id,
      title: unit.heading,
      category,
      whatChanges: [
        {
          text: unit.heading,
          quote: unit.text.slice(0, 100),
        },
      ],
      whoIsAffected: [],
      dates: start ? [start] : [],
      sources: [
        {
          unitKey: unit.key,
          url: unit.url,
          title: unit.docTitle,
          kind: unit.kind,
          published: unit.published,
          ruleDates: unit.ruleDates,
        },
      ],
      officialText: unit.text.slice(0, 500),
      writer: 'model',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  };

  const seedEnglish = seedCard('card-english', englishUnit, 'Work');
  const seedGraduate = seedCard('card-graduate', graduateUnit, 'Student');

  expect(toNewsItem(seedEnglish, '2026-12-23').date).toBe('Effective 26 March 2027');
  expect(toNewsItem(seedGraduate, '2026-12-23').date).toBe('Effective 1 January 2027');

  const groupA = [
    'English Language Requirement for Settlement as a Skilled Worker',
    'Future Increase in Skilled Worker ILR English Language Requirement to B2',
    'English Language Requirement for Indefinite Leave to Remain to Increase to B2 Level',
    'English Language Requirement for Settlement (ILR) to Increase to B2',
    'Increased English language requirement for Settlement',
  ];
  const groupB = [
    'Graduate Visa Shortened and High Potential Individual Route Expanded',
    'Graduate visas reduced to 18 months for new applicants',
    'Graduate Visa Route to Retain Two-Year Duration for High-Compliance Universities',
    'Budget 2026 Announcements: Graduate Route Shortening and HPI Visa Expansion',
  ];

  const categories: StoredCard['category'][] = ['Work', 'Student', 'Family', 'Asylum', 'General'];
  const oldTitles = [
    ...groupA.map(title => ({ title, expected: 'card-english' })),
    ...groupB.map(title => ({ title, expected: 'card-graduate' })),
  ];
  const oldUnits = oldTitles.map((entry, index) => ({
    ...entry,
    unit: titleUnit(entry.title, index),
  }));

  for (const category of categories) {
    const cards = [
      { ...seedEnglish, category },
      { ...seedGraduate, category },
    ];
    for (const entry of oldUnits) {
      expect(candidatesFor(entry.unit, cards).map(card => card.id)).toContain(
        entry.expected
      );
    }
  }

  let cards = [seedEnglish, seedGraduate];
  let expected = seedEnglish.id;
  const ask = jest.fn().mockImplementation(async () => ({
    same_as: expected,
    reason: 'same real change',
  }));
  for (const entry of oldUnits) {
    expected = entry.expected;
    const result = await findSame(
      entry.unit,
      cards,
      ask as unknown as typeof import('./models.js').askModel
    );
    expect(result).toEqual({ result: 'same', cardId: entry.expected });
    if (result.result === 'new') {
      cards = [
        ...cards,
        seedCard(`new-${cards.length + 1}`, entry.unit, 'General'),
      ];
    }
  }
  expect(cards).toHaveLength(2);
});
