/**
 * @jest-environment node
 * @jest-environment-options {"window": {}}
 */
import type { NewsItem } from '../../types.js';
import { parseTimeline } from '../../components/news/newsShared.js';
import { checkDraft, parseDraft, statusOf, toNewsItem } from './card.js';
import type { Draft } from './card.js';
import type { CardSource, Point, StoredCard } from './types.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

function makeSource(overrides: Partial<CardSource> = {}): CardSource {
  return {
    unitKey: 'unit-1',
    url: 'https://www.gov.uk/government/publications/statement-of-changes-hc-1691',
    title: 'Statement of changes to the Immigration Rules: HC 1691, 5 March 2026',
    kind: 'rules',
    published: '2026-03-05',
    ruleDates: [],
    ...overrides,
  };
}

function makePoint(text = 'A change applies to workers.', quote = 'A change applies to workers from 2027.'): Point {
  return { text, quote };
}

function makeCard(overrides: Partial<StoredCard> = {}): StoredCard {
  return {
    id: 'card-1',
    title: 'Immigration Rules change',
    category: 'Work',
    whatChanges: [makePoint()],
    whoIsAffected: [],
    dates: [],
    sources: [makeSource()],
    officialText: 'Official text about the change.',
    writer: 'model',
    createdAt: '2026-03-05T00:00:00.000Z',
    updatedAt: '2026-03-05T00:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
});

test('test_1_quote_number_month_and_length_checks', () => {
  const source = [
    'The \u201cnew\u201d rule applies\u00a0to all workers from 5 March 2026\u201327.',
    'The fee is 1,000 pounds for all workers.',
    'The rule starts in March for all workers.',
    'Workers including students must apply.',
    'Workers can apply from 5 March 2026.',
  ].join(' ');
  const draft: Draft = {
    headline: {
      text: 'The new rule applies to all workers.',
      quote: 'The \u201cnew\u201d rule applies to all workers',
    },
    whatChanges: [
      {
        text: 'The new rule applies to all workers from 5 March 2026.',
        quote: 'The "new" rule applies to all workers from 5 March 2026-27.',
      },
      {
        text: 'The fee is 1000 pounds for all workers.',
        quote: 'The fee is 900 pounds for all workers.',
      },
      {
        text: 'The fee is 500 pounds for all workers.',
        quote: 'The fee is 1,000 pounds for all workers.',
      },
      {
        text: 'The rule starts in April for all workers.',
        quote: 'The rule starts in March for all workers.',
      },
      {
        text: 'The rule applies.',
        quote: 'The rule',
      },
      {
        text: 'Workers \u2014 including students \u2014 must apply.',
        quote: 'Workers including students must apply.',
      },
      {
        text: 'The fee is 1000 pounds for all workers.',
        quote: 'The fee is 1,000 pounds for all workers.',
      },
      {
        text: 'Workers may apply from 5 March 2026.',
        quote: 'Workers can apply from 5 March 2026.',
      },
    ],
    whoIsAffected: [],
    dates: [],
    category: 'Work',
  };

  const result = checkDraft(draft, [source], '2026-03-05');
  expect(result.headline.text).toBe('The new rule applies to all workers.');
  expect(result.whatChanges.map(point => point.text)).toEqual([
    'The new rule applies to all workers from 5 March 2026.',
    'Workers, including students, must apply.',
    'The fee is 1000 pounds for all workers.',
    'Workers may apply from 5 March 2026.',
  ]);
  expect(result.whatChanges.every(point => !/[\u2013\u2014]/.test(point.text))).toBe(true);
});

test('test_2_start_date_equal_to_published_needs_exception_quote', () => {
  const source =
    'The change applies under the new earned settlement model set out before Parliament today. All visitors will be barred from visiting the UK from today.';
  const draft: Draft = {
    headline: { text: 'A change applies.', quote: 'The change applies under the new earned settlement model' },
    whatChanges: [],
    whoIsAffected: [],
    dates: [
      {
        date: '2026-03-05',
        event: 'visitors barred',
        kind: 'starts',
        quote: 'under the new earned settlement model set out before Parliament today',
      },
      {
        date: '2026-03-05',
        event: 'visitors barred',
        kind: 'starts',
        quote: 'will be barred from visiting the UK from today',
      },
    ],
    category: 'General',
  };

  const result = checkDraft(draft, [source], '2026-03-05');
  expect(result.dates).toHaveLength(1);
  expect(result.dates[0].quote).toBe('will be barred from visiting the UK from today');
});

test('test_3_status_is_worked_out_from_dates_and_kind', () => {
  const rulesSource = makeSource({ unitKey: 'rules-en', kind: 'rules', published: '2026-03-05' });
  const rulesCard = makeCard({
    sources: [rulesSource],
    dates: [
      {
        date: '2027-03-26',
        event: 'English language requirement starts',
        kind: 'starts',
        quote: 'The requirement starts on 26 March 2027.',
        unitKey: 'rules-en',
      },
    ],
  });
  const before = JSON.stringify(rulesCard);
  expect(statusOf(rulesCard, '2026-12-23')).toBe('Laid');
  expect(statusOf(rulesCard, '2027-03-26')).toBe('Active');
  expect(JSON.stringify(rulesCard)).toBe(before);

  const budgetCard = makeCard({
    sources: [makeSource({ unitKey: 'budget-2026', kind: 'budget', published: '2026-11-26' })],
    whatChanges: [makePoint()],
  });
  expect(statusOf(budgetCard, '2026-12-23')).toBe('Proposed');

  const statementCard = makeCard({
    sources: [makeSource({ unitKey: 'statement-1', kind: 'statement', published: '2026-12-01' })],
    whatChanges: [],
    writer: 'model',
  });
  expect(statusOf(statementCard, '2026-12-23')).toBe('Discussion');
  expect(statusOf({ ...statementCard, writer: null }, '2026-12-23')).toBe('Discussion');
  expect(
    statusOf(
      makeCard({
        sources: [makeSource({ unitKey: 'news-1', kind: 'news', published: '2026-12-01' })],
        whatChanges: [],
        writer: null,
      }),
      '2026-12-23'
    )
  ).toBe('Unknown');

  const mixedRulesCard = makeCard({
    sources: [
      makeSource({
        unitKey: 'rules-mixed',
        kind: 'rules',
        ruleDates: ['2026-01-01', '2027-01-01'],
      }),
    ],
    dates: [],
  });
  expect(statusOf(mixedRulesCard, '2026-12-23')).toBe('Unknown');

  const partialRulesCard = makeCard({
    sources: [
      makeSource({
        unitKey: 'rules-partial',
        kind: 'rules',
        ruleDates: ['2027-03'],
      }),
    ],
    dates: [],
  });
  expect(statusOf(partialRulesCard, '2027-03-26')).toBe('Laid');
  expect(statusOf(partialRulesCard, '2027-04-01')).toBe('Active');
});

test('test_4_newer_source_start_date_wins_over_older_source', () => {
  const oldSource = makeSource({
    unitKey: 'old-rules',
    url: 'https://www.gov.uk/government/publications/old-rules',
    published: '2025-01-01',
    ruleDates: ['2026-01-01'],
  });
  const newSource = makeSource({
    unitKey: 'new-rules',
    url: 'https://www.gov.uk/government/publications/new-rules',
    published: '2026-03-05',
  });
  const card = makeCard({
    sources: [oldSource, newSource],
    dates: [
      {
        date: '2026-01-01',
        event: 'Old rules start',
        kind: 'starts',
        quote: 'The old rules start on 1 January 2026.',
        unitKey: 'old-rules',
      },
      {
        date: '2027-03-26',
        event: 'New rules start',
        kind: 'starts',
        quote: 'The new rules start on 26 March 2027.',
        unitKey: 'new-rules',
      },
    ],
  });

  expect(statusOf(card, '2026-12-23')).toBe('Laid');
  const item = toNewsItem(card, '2026-12-23');
  expect(item.date).toBe('Effective 26 March 2027');
  expect(item.nextSteps).toContain('Starts on 26 March 2027.');
});

test('test_5_future_start_never_says_in_force_and_timeline_parses', () => {
  const rulesSource = makeSource({
    unitKey: 'rules-1691',
    title: 'Statement of changes to the Immigration Rules: HC 1691, 5 March 2026',
    kind: 'rules',
    published: '2026-03-05',
  });
  const card = makeCard({
    sources: [rulesSource],
    dates: [
      {
        date: '2027-03-26',
        event: 'English language requirement starts',
        kind: 'starts',
        quote: 'The requirement starts on 26 March 2027.',
        unitKey: 'rules-1691',
      },
      {
        date: '2028-07-31',
        event: 'temporary scheme closes: for now; see page',
        kind: 'ends',
        quote: 'The temporary scheme closes on 31 July 2028.',
        unitKey: 'rules-1691',
      },
    ],
    whatChanges: [makePoint('Workers must meet the new requirement.', 'The requirement starts on 26 March 2027.')],
  });

  const item = toNewsItem(card, '2026-12-23');
  expect(item.nextSteps).toBe(
    'Starts on 26 March 2027. Ends 31 July 2028: Temporary scheme closes: for now; see page.'
  );
  expect(JSON.stringify(item).toLowerCase()).not.toContain('in force');
  expect(parseTimeline(item.timeline)).toEqual([
    { date: '5 March 2026', event: 'Laid before Parliament (HC 1691)' },
    { date: '26 March 2027', event: 'English language requirement starts' },
    { date: '31 July 2028', event: 'Temporary scheme closes for now see page' },
  ]);
});

test('test_6_parse_draft_rejects_bad_headline_and_drops_bad_point', () => {
  expect(
    parseDraft({
      headline: 'plain string',
      what_changes: [],
      who_is_affected: [],
      dates: [],
      category: 'Work',
    })
  ).toBeNull();

  const parsed = parseDraft({
    headline: { text: 'Headline', quote: 'A quote from the official page.' },
    what_changes: [
      { text: 'Good point.', quote: 'A quote from the official page.' },
      { text: 42, quote: 'A quote from the official page.' },
    ],
    who_is_affected: [{ text: 'Workers.', quote: 'Another quote from the official page.' }],
    dates: [
      {
        date: '2027-03-26',
        event: 'Starts',
        kind: 'starts',
        quote: 'Starts on 26 March 2027.',
      },
    ],
    category: 'Work',
  });

  expect(parsed).not.toBeNull();
  expect(parsed?.headline).toEqual({ text: 'Headline', quote: 'A quote from the official page.' });
  expect(parsed?.whatChanges).toEqual([
    { text: 'Good point.', quote: 'A quote from the official page.' },
  ]);
  expect(parsed?.whoIsAffected).toHaveLength(1);
  expect(parsed?.dates).toHaveLength(1);
  expect(parsed?.category).toBe('Work');
});

test('test_8_official_only_card_is_complete_news_item', () => {
  const officialText = 'The official page says the process changes on 26 March 2027.';
  const card = makeCard({
    whatChanges: [],
    whoIsAffected: [],
    writer: null,
    officialText,
    sources: [
      makeSource({
        unitKey: 'rules-only',
        kind: 'rules',
        ruleDates: ['2027-03-26'],
      }),
    ],
    dates: [],
  });

  const item = toNewsItem(card, '2026-12-23');
  expect(item.summary).toBe(officialText);
  expect(item.details).toBe(officialText);
  expect(item.impact).toBe('See the official page for who this affects.');
  expect(item.aiWritten).toBe(false);
  expect(item.status).toBe('Laid');

  const required: (keyof NewsItem)[] = [
    'id',
    'title',
    'status',
    'date',
    'parsedDate',
    'category',
    'summary',
    'details',
    'impact',
    'nextSteps',
    'timeline',
    'searchKeywords',
    'sourceUrl',
    'createdAt',
    'updatedAt',
  ];
  for (const field of required) {
    expect(item[field]).toBeDefined();
  }
  expect(typeof item.parsedDate).toBe('number');
  expect(Array.isArray(item.officialSources)).toBe(true);
});

test('test_3_joined_quote_and_extra_full_stop_checks', () => {
  const sources = [
    'The fee is 1000 pounds for all workers.',
    'The rule starts on 5 March 2026 for all applicants',
  ];
  const draft: Draft = {
    headline: {
      text: 'The fee is 1000 pounds for all workers.',
      quote: 'The fee is 1000 pounds for all workers.',
    },
    whatChanges: [
      {
        text: 'The fee is 1000 pounds and the rule starts on 5 March 2026.',
        quote:
          'The fee is 1000 pounds for all workers. [...] The rule starts on 5 March 2026 for all applicants',
      },
      {
        text: 'The rule starts on 5 March 2026 for all applicants.',
        quote: 'The rule starts on 5 March 2026 for all applicants.',
      },
      {
        text: 'The fee is 1000 pounds and the rule starts on 5 March 2026.',
        quote:
          'The fee is 1000 pounds for all workers. [...] This second half is not in any official source.',
      },
    ],
    whoIsAffected: [],
    dates: [],
    category: 'Work',
  };

  const result = checkDraft(draft, sources, '2026-03-05');
  expect(result.whatChanges).toHaveLength(2);
  expect(result.whatChanges[0].text).toBe(
    'The fee is 1000 pounds and the rule starts on 5 March 2026.'
  );
  expect(result.whatChanges[1].text).toBe(
    'The rule starts on 5 March 2026 for all applicants.'
  );
});

it('badges a news page by what it reports: done, planned or neither', () => {
  const news = (text: string) =>
    statusOf(
      makeCard({
        sources: [makeSource({ unitKey: 'news-9', kind: 'news', published: '2026-12-03' })],
        dates: [],
        whatChanges: [{ text, quote: text }],
      }),
      '2026-12-23'
    );
  expect(news('The Home Office has revoked the licence of the university.')).toBe('Active');
  expect(news('The government will introduce digital ID.')).toBe('Proposed');
  expect(news('Arrests rose over the year.')).toBe('Discussion');
});

test('test_7_plan_starts_and_partial_starts_are_consequences_kept_apart_from_rules', () => {
  const planCard = (kind: CardSource['kind'], date = '2026-10-28'): StoredCard =>
    makeCard({
      sources: [makeSource({ unitKey: 'plan-1', kind, published: '2026-09-01' })],
      dates: [
        {
          date,
          event: 'Change starts',
          kind: 'starts',
          quote: 'The plan says the change applies from 28 October 2026.',
          unitKey: 'plan-1',
        },
      ],
      whatChanges: [makePoint()],
    });

  for (const kind of ['budget', 'bill', 'consultation'] as const) {
    const card = planCard(kind);
    expect(statusOf(card, '2026-10-01')).toBe('Proposed');
    expect(statusOf(card, '2026-12-23')).toBe('Proposed');
  }

  const budgetCard = planCard('budget');
  const budgetAhead = toNewsItem(budgetCard, '2026-10-01');
  expect(budgetAhead.date).toBe('Planned from 28 October 2026');
  expect(budgetAhead.nextSteps).toBe(
    'Planned to apply from 28 October 2026. The law is not in place on the official page yet.'
  );
  const budgetAfter = toNewsItem(budgetCard, '2026-12-23');
  expect(budgetAfter.date).toBe('Planned from 28 October 2026');
  expect(budgetAfter.nextSteps).toBe(
    'Planned to apply from 28 October 2026. The law is not in place on the official page yet.'
  );

  const partialCard = (dates: string[]): StoredCard =>
    makeCard({
      sources: [makeSource({ unitKey: 'plan-2', kind: 'budget', published: '2026-11-26' })],
      dates: dates.map(date => ({
        date,
        event: 'Change starts',
        kind: 'starts' as const,
        quote: 'The plan gives a start date.',
        unitKey: 'plan-2',
      })),
      whatChanges: [makePoint()],
    });

  const yearCard = partialCard(['2028-03', '2027']);
  expect(statusOf(yearCard, '2026-12-23')).toBe('Proposed');
  expect(toNewsItem(yearCard, '2026-12-23').nextSteps).toBe(
    'Planned for 2027. No exact start date on the official page yet.'
  );

  const monthCard = partialCard(['2027-03']);
  expect(statusOf(monthCard, '2026-12-23')).toBe('Proposed');
  expect(toNewsItem(monthCard, '2026-12-23').nextSteps).toBe(
    'Planned for March 2027. No exact start date on the official page yet.'
  );

  expect(toNewsItem(partialCard(['2026-03']), '2026-12-23').nextSteps).toBe(
    'No start date on the official page yet.'
  );
  expect(toNewsItem(partialCard(['2027']), '2028-01-01').nextSteps).toBe(
    'No start date on the official page yet.'
  );

  const rulesCard = makeCard({
    sources: [makeSource({ unitKey: 'rules-1', kind: 'rules', published: '2026-03-05' })],
    dates: [
      {
        date: '2027-03-26',
        event: 'English language requirement starts',
        kind: 'starts',
        quote: 'The requirement starts on 26 March 2027.',
        unitKey: 'rules-1',
      },
    ],
    whatChanges: [makePoint()],
  });
  expect(statusOf(rulesCard, '2026-12-23')).toBe('Laid');
  expect(statusOf(rulesCard, '2027-03-26')).toBe('Active');
  const rulesItem = toNewsItem(rulesCard, '2026-12-23');
  expect(rulesItem.date).toBe('Effective 26 March 2027');
  expect(rulesItem.nextSteps).toBe('Starts on 26 March 2027.');
});

test('test_f10_next_steps_adds_the_old_rules_sentence_after_the_start_date', () => {
  const source = makeSource({
    unitKey: 'rules-old',
    kind: 'rules',
    published: '2026-12-10',
    oldRules: { '2027-01-01': 'certificate', '2027-01-27': 'application' },
  });
  const cardFor = (date: string): StoredCard =>
    makeCard({
      sources: [source],
      dates: [
        {
          date,
          event: 'Change starts',
          kind: 'starts',
          quote: `The change starts on ${date}.`,
          unitKey: 'rules-old',
        },
      ],
    });

  expect(toNewsItem(cardFor('2027-01-01'), '2026-12-23').nextSteps).toBe(
    'Starts on 1 January 2027. Applications with a certificate of sponsorship issued before 1 January 2027 are decided under the old rules.'
  );
  expect(toNewsItem(cardFor('2027-01-27'), '2026-12-23').nextSteps).toBe(
    'Starts on 27 January 2027. Applications made before 27 January 2027 are decided under the old rules.'
  );
});

test('test_f11_to_news_item_sets_point_count_from_what_changes', () => {
  const card = makeCard({
    whatChanges: [
      makePoint('First point.', 'First point quote.'),
      makePoint('Second point.', 'Second point quote.'),
      makePoint('Third point.', 'Third point quote.'),
    ],
  });
  expect(toNewsItem(card, '2026-12-23').pointCount).toBe(3);
});

test('only an Act is Passed: rule changes are Laid until they start, then Active', () => {
  const card = (kind: 'rules' | 'act') =>
    ({
      sources: [{ kind, title: 'T', url: 'https://www.gov.uk/x', published: '2026-12-10', unitKey: 'u' }],
      dates: [{ kind: 'starts', date: '2027-01-04', event: 'Change starts', unitKey: 'u' }],
      whatChanges: [{ text: 'A change.' }],
      writer: 'w',
    }) as unknown as Parameters<typeof statusOf>[0];
  expect(statusOf(card('rules'), '2027-01-03')).toBe('Laid');
  expect(statusOf(card('rules'), '2027-01-04')).toBe('Active');
  expect(statusOf(card('act'), '2027-01-03')).toBe('Passed');
  expect(statusOf(card('act'), '2027-01-04')).toBe('Active');
});

test.each([
  ['rules', 'Laid'],
  ['act', 'Passed'],
] as const)('a news page that gives the start date does not hide the %s behind it', (kind, status) => {
  const source = (k: string, unitKey: string, published: string, extra = {}) =>
    ({ kind: k, title: 'T', url: `https://www.gov.uk/${unitKey}`, published, unitKey, ...extra });
  const card = (dates: unknown[], extra = {}) =>
    ({
      sources: [source(kind, 'law', '2026-12-10', extra), source('news', 'news', '2026-12-12')],
      dates,
      whatChanges: [{ text: 'A change.' }],
      writer: 'w',
    }) as unknown as Parameters<typeof statusOf>[0];
  const start = { kind: 'starts', date: '2027-01-04', event: 'Change starts', unitKey: 'news' };
  expect(statusOf(card([start]), '2026-12-23')).toBe(status);
  expect(statusOf(card([], { ruleDates: ['2027-01-04'] }), '2026-12-23')).toBe(status);
});
