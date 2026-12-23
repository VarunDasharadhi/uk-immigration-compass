/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import type { OfficialDoc } from './types.js';
import {
  EXTRA_DOCUMENTS,
  fetchUnits,
  listDocuments,
  parseNewsList,
  parseRulesList,
  splitBudget,
  splitRules,
  wholePage,
} from './sources.js';

const originalFetch = global.fetch;
const originalEnv = { ...process.env };

afterEach(() => {
  global.fetch = originalFetch;
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

interface Fixture {
  page: {
    base_path: string;
    title: string;
    description: string;
    document_type: string;
    public_updated_at: string;
    first_published_at: string;
    details: {
      body: string;
      attachments: { attachment_type: string; title: string; url: string }[];
    };
  };
  memorandum: { url: string; body: string };
  statement: { url: string; body: string };
}

function loadFixture(name: string): Fixture {
  const file = path.resolve(process.cwd(), 'services/news/fixtures', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Fixture;
}

function docFromFixture(fixture: Fixture, published: string): OfficialDoc {
  return {
    url: `https://www.gov.uk${fixture.page.base_path}`,
    title: fixture.page.title,
    description: fixture.page.description,
    kind: 'rules',
    published,
    updatedAt: fixture.page.public_updated_at,
  };
}

function splitFixture(name: string, published = '2026-01-01') {
  const fixture = loadFixture(name);
  return splitRules(
    docFromFixture(fixture, published),
    fixture.memorandum.url,
    fixture.memorandum.body,
    fixture.statement.body
  );
}

function jsonResponse(payload: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => payload,
  };
}

describe('news sources', () => {
  it('test_1_gives_every_overview_item_a_unit_plus_minor', () => {
    const expected: Record<string, number> = {
      hc791: 9,
      hc584: 9,
      hc259: 10,
      hc1691: 20,
      hc1491: 4,
      hc1333: 14,
    };
    for (const [name, count] of Object.entries(expected)) {
      const units = splitFixture(name);
      expect(units).toHaveLength(count);
      const keys = units.map(unit => unit.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it('test_2_keeps_each_units_text_out_of_the_next_unit', () => {
    const units1691 = splitFixture('hc1691', '2026-03-05');
    const english = units1691.find(
      unit => unit.heading === 'Change to English language requirements'
    );
    expect(english).toBeDefined();
    expect(english!.text).toContain('26 March 2027');

    const units1333 = splitFixture('hc1333', '2025-10-14');
    const graduate = units1333.find(unit =>
      unit.heading.includes('Graduate route to 18 months')
    );
    expect(graduate).toBeDefined();
    expect(graduate!.text).toContain('1 January 2027');

    for (const name of ['hc791', 'hc584', 'hc259', 'hc1691', 'hc1491', 'hc1333']) {
      const units = splitFixture(name);
      for (let i = 0; i < units.length - 1; i += 1) {
        const next = units[i + 1];
        if (next.minor) continue;
        const prefix = `${next.heading}\n\n`;
        if (!next.text.startsWith(prefix)) continue;
        const body = next.text.slice(prefix.length);
        const paragraph = body
          .split('\n\n')
          .find(part => /^\d+\.\d+\b/.test(part.trim()));
        if (paragraph) {
          expect(units[i].text).not.toContain(paragraph);
        }
      }
    }
  });

  it('test_3_keeps_skilled_worker_subsections_and_start_text', () => {
    const units = splitFixture('hc791', '2026-12-10');
    const unit = units.find(candidate =>
      /Skilled Worker: phased approach to implementation of Earned Settlement/i.test(
        candidate.heading
      )
    );
    expect(unit).toBeDefined();
    expect(unit!.text).toContain('28 days');
    expect(unit!.text).toContain('\u00a325,000');
    expect(unit!.startText).toContain('27 January 2027');
  });

  it('test_4_reads_rule_dates_from_the_statement', () => {
    const hc791 = splitFixture('hc791', '2026-12-10');
    expect(hc791[0].ruleDates).toEqual([
      '2026-12-10',
      '2026-12-31',
      '2027-01-01',
      '2027-01-04',
      '2027-01-27',
    ]);
    const hc1491 = splitFixture('hc1491', '2025-12-09');
    expect(hc1491[0].ruleDates).toContain('2025-12-09');
  });

  it('test_5_minor_unit_lists_its_subheadings', () => {
    const units = splitFixture('hc791', '2026-12-10');
    const minor = units.find(unit => unit.minor);
    expect(minor).toBeDefined();
    expect(minor!.heading).toBe('Other minor changes to the Immigration Rules');
    expect(minor!.text).toContain(
      'Appendix Ukraine: changes to the provisions for Third Country National dependants'
    );
    expect(minor!.text).not.toContain('Other drafting changes');
  });

  it('test_6_splits_budget_lines_by_dash_and_visa_words', () => {
    const doc: OfficialDoc = {
      url: 'https://www.gov.uk/government/publications/budget-2026-document',
      title: 'Budget 2026 document',
      description: '',
      kind: 'budget',
      published: '2026-10-28',
      updatedAt: '2026-10-28T00:00:00.000Z',
    };
    const html = `<div class="govspeak"><ul>
      <li><p>Extending the graduate visa from 18 months to two years for eligible universities \u2013 applies to applications from 1 January 2027</p></li>
      <li><p>Income tax thresholds \u2013 frozen until 2030</p></li>
      <li><p>Immigration skills charge - increased for sponsors</p></li>
    </ul></div>`;
    const units = splitBudget(doc, doc.url, html);
    const graduate = units.find(
      unit =>
        unit.heading ===
        'Extending the graduate visa from 18 months to two years for eligible universities'
    );
    expect(graduate).toBeDefined();
    expect(graduate!.text).toBe(
      'Extending the graduate visa from 18 months to two years for eligible universities \u2013 applies to applications from 1 January 2027'
    );
    expect(units.some(unit => /tax/i.test(unit.heading))).toBe(false);
    expect(units.some(unit => /Immigration skills charge/i.test(unit.heading))).toBe(true);
  });

  it('test_7_parses_rules_dates_and_lists_documents_in_order', async () => {
    const rulesPayload = {
      links: {
        documents: [
          {
            title: 'Statement of changes to the Immigration Rules: HC 1691, 5 March 2026',
            base_path:
              '/government/publications/statement-of-changes-to-the-immigration-rules-hc-1619-5-march-2026',
            public_updated_at: '2026-03-06T09:43:00+00:00',
          },
          {
            title: '',
            base_path: '/government/publications/broken',
            public_updated_at: '2026-03-06T09:43:00+00:00',
          },
          {
            title: 'Statement of changes to the Immigration Rules: HC 1491, 9 December 2025',
            base_path:
              '/government/publications/statement-of-changes-to-the-immigration-rules-hc-1491-9-december-2025',
            public_updated_at: '2025-12-11T11:48:40+00:00',
          },
        ],
      },
    };
    const parsedRules = parseRulesList(rulesPayload);
    expect(parsedRules).toHaveLength(2);
    const hc1691 = parsedRules.find(rule => rule.title.includes('HC 1691'));
    expect(hc1691).toBeDefined();
    expect(hc1691!.published).toBe('2026-03-05');
    expect(hc1691!.updatedAt).toBe('2026-03-06T09:43:00+00:00');

    const newsPayload = {
      results: [
        {
          title: 'Same day news',
          description: 'A news story',
          link: '/government/news/same-day',
          public_timestamp: '2026-03-05T12:00:00+00:00',
          content_store_document_type: 'news_story',
        },
        {
          title: 'Old news',
          description: 'Too old',
          link: '/government/news/old',
          public_timestamp: '2026-03-04T12:00:00+00:00',
          content_store_document_type: 'news_story',
        },
        {
          title: '',
          description: 'Malformed',
          link: '/government/news/malformed',
          public_timestamp: '2026-03-05T12:00:00+00:00',
          content_store_document_type: 'news_story',
        },
      ],
    };
    const calls: string[] = [];
    global.fetch = jest.fn(async (input: any) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('https://www.gov.uk/api/search.json')) {
        return jsonResponse(newsPayload);
      }
      if (
        url ===
        'https://www.gov.uk/api/content/government/collections/immigration-rules-statement-of-changes'
      ) {
        return jsonResponse(rulesPayload);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const docs = await listDocuments({ since: '2026-03-05' });
    const listedHc1491 = docs.find(doc => doc.title.includes('HC 1491'));
    const listedHc1691 = docs.find(doc => doc.title.includes('HC 1691'));
    expect(listedHc1491).toBeDefined();
    expect(listedHc1691).toBeDefined();
    expect(docs[0].title).toContain('HC 1491');
    const sameDay = docs.find(doc => doc.title === 'Same day news');
    expect(sameDay).toBeDefined();
    expect(docs.indexOf(listedHc1691!)).toBeLessThan(docs.indexOf(sameDay!));
    expect(docs.some(doc => doc.title === 'Old news')).toBe(false);
    expect(docs.some(doc => doc.title === 'Budget 2026 document')).toBe(true);
    expect(EXTRA_DOCUMENTS).toHaveLength(1);
    expect(calls.filter(url => url.startsWith('https://www.gov.uk/api/search.json'))).toHaveLength(1);

    const newsOnly = parseNewsList({
      results: [
        {
          title: 'Statement',
          description: '',
          link: '/government/news/statement',
          public_timestamp: '2026-03-05T12:00:00+00:00',
          content_store_document_type: 'written_statement',
        },
        {
          title: 'Consultation',
          description: '',
          link: '/government/consultations/one',
          public_timestamp: '2026-03-05T12:00:00+00:00',
          content_store_document_type: 'open_consultation',
        },
        {
          title: 'Dropped',
          description: '',
          link: '/government/news/dropped',
          public_timestamp: '2026-03-05T12:00:00+00:00',
          content_store_document_type: 'correspondence',
        },
      ],
    });
    expect(newsOnly.map(doc => doc.kind).sort()).toEqual(['consultation', 'statement']);
  });

  it('test_8_throws_on_list_failure_and_empty_body', async () => {
    global.fetch = jest.fn(async (input: any) => {
      const url = String(input);
      if (url.startsWith('https://www.gov.uk/api/search.json')) {
        return jsonResponse({ results: [] });
      }
      if (
        url ===
        'https://www.gov.uk/api/content/government/collections/immigration-rules-statement-of-changes'
      ) {
        return jsonResponse({ error: 'boom' }, false, 500);
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;
    await expect(listDocuments({ since: '2026-03-05' })).rejects.toThrow(/500/);

    global.fetch = jest.fn(async () => {
      return jsonResponse({ details: { body: '', attachments: [] } });
    }) as unknown as typeof fetch;
    const doc: OfficialDoc = {
      url: 'https://www.gov.uk/government/news/empty-page',
      title: 'Empty page',
      description: '',
      kind: 'news',
      published: '2026-03-05',
      updatedAt: '2026-03-05T12:00:00+00:00',
    };
    await expect(fetchUnits(doc)).rejects.toThrow(/no body text/i);
  });

  it('builds a whole page unit with description and body', () => {
    const doc: OfficialDoc = {
      url: 'https://www.gov.uk/government/news/story',
      title: 'Story title',
      description: 'Short summary',
      kind: 'news',
      published: '2026-03-05',
      updatedAt: '2026-03-05T12:00:00+00:00',
    };
    const units = wholePage(doc, '<div class="govspeak"><p>Body copy</p></div>');
    expect(units).toHaveLength(1);
    expect(units[0].heading).toBe('Story title');
    expect(units[0].text).toBe('Short summary\n\nBody copy');
    expect(units[0].startText).toBe('');
  });
});

test('test_f8_units_use_first_published_at_and_keep_updated_at', async () => {
  const doc: OfficialDoc = {
    url: 'https://www.gov.uk/government/news/first-date',
    title: 'First date story',
    description: 'Short summary',
    kind: 'news',
    published: '2026-12-20',
    updatedAt: '2026-12-21T10:00:00.000Z',
  };
  global.fetch = jest.fn(async () =>
    jsonResponse({
      first_published_at: '2026-12-10T10:42:00+00:00',
      details: { body: '<p>Story body from the page.</p>', attachments: [] },
    })
  ) as unknown as typeof fetch;
  const units = await fetchUnits(doc);
  expect(units).toHaveLength(1);
  expect(units[0].published).toBe('2026-12-10');
  expect(units[0].updatedAt).toBe(doc.updatedAt);

  global.fetch = jest.fn(async () =>
    jsonResponse({
      first_published_at: 'not a date',
      details: { body: '<p>Story body from the page.</p>', attachments: [] },
    })
  ) as unknown as typeof fetch;
  const fallback = await fetchUnits(doc);
  expect(fallback[0].published).toBe('2026-12-20');
  expect(fallback[0].updatedAt).toBe(doc.updatedAt);
});

test('test_f9_old_rules_recorded_for_every_group_of_a_start_date', () => {
  const hc791 = splitFixture('hc791', '2026-12-10');
  expect(hc791).toHaveLength(9);
  for (const unit of hc791) {
    expect(unit.oldRules).toEqual({
      '2027-01-01': 'certificate',
      '2027-01-27': 'application',
    });
  }
  expect(hc791[0].oldRules).not.toHaveProperty('2027-01-04');
  expect(hc791[0].oldRules).not.toHaveProperty('2026-12-31');

  const hc1691 = splitFixture('hc1691', '2026-03-05');
  expect(hc1691[0].oldRules).toBeUndefined();
  expect('oldRules' in hc1691[0]).toBe(false);

  const hc1333 = splitFixture('hc1333', '2025-10-14');
  expect(hc1333[0].oldRules).toEqual({ '2026-01-08': 'application' });

  const hc1491 = splitFixture('hc1491', '2025-12-09');
  expect(hc1491[0].oldRules).toBeUndefined();
  expect('oldRules' in hc1491[0]).toBe(false);
});

test('a Statement of Changes keeps the day it was laid, not the day it reached GOV.UK', async () => {
  const file = path.resolve(process.cwd(), 'services/news/fixtures/hc1691.json');
  const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
  const page = `https://www.gov.uk${fixture.page.base_path}`;
  global.fetch = jest.fn(async (input: unknown) => {
    const url = String(input);
    if (url.endsWith(fixture.page.base_path)) {
      return jsonResponse({
        first_published_at: '2026-03-06T09:00:00+00:00',
        details: {
          body: '<p>Statement of changes.</p>',
          attachments: [
            { url: `${fixture.page.base_path}/explanatory-memorandum-accessible`, title: 'Explanatory memorandum (accessible)' },
            { url: `${fixture.page.base_path}/statement-accessible`, title: 'Statement of changes (accessible)' },
          ],
        },
      });
    }
    const part = url.includes('memorandum') ? fixture.memorandum : fixture.statement;
    return jsonResponse({ details: { body: part.body } });
  }) as unknown as typeof fetch;
  const units = await fetchUnits({
    url: page,
    title: fixture.page.title,
    description: fixture.page.description,
    kind: 'rules',
    published: '2026-03-05',
    updatedAt: fixture.page.public_updated_at,
  });
  expect(units.length).toBeGreaterThan(5);
  for (const unit of units) expect(unit.published).toBe('2026-03-05');
});
