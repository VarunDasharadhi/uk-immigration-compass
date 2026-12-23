import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockCreate = jest.fn();
const mockAnthropic = jest.fn();
const mockCheck = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
  class AuthenticationError extends Error {}
  class PermissionDeniedError extends Error {}
  const ctor: any = jest.fn((...args: any[]) => mockAnthropic(...args));
  ctor.AuthenticationError = AuthenticationError;
  ctor.PermissionDeniedError = PermissionDeniedError;
  return {
    __esModule: true,
    default: ctor,
    AuthenticationError,
    PermissionDeniedError,
  };
});

const mockGetRedisClient = jest.fn();
const mockGetFresh = jest.fn();
const mockSet = jest.fn();

jest.mock('./cache.js', () => ({
  getRedisClient: (...args: any[]) => mockGetRedisClient(...args),
  getFresh: (...args: any[]) => mockGetFresh(...args),
  set: (...args: any[]) => mockSet(...args),
  setStrict: (...args: any[]) => mockSet(...args),
}));

jest.mock('../services/apiClient', () => ({
  apiClient: { fetchOfficialNews: jest.fn() },
}));

jest.mock('../data/sample-explanations.json', () => ({
  'https://www.gov.uk/rules/sample-rule': {
    updatedAt: '2026-01-02T00:00:00Z',
    explanation: {
      whatChanges: [{ text: 'A sample point.', quote: 'Official sample wording for the rule change.' }],
      whoIsAffected: [],
      startDates: [],
    },
  },
  'https://www.gov.uk/government/news/sample-news': {
    updatedAt: '2026-12-20T10:00:00Z',
    explanation: {
      whatChanges: [{ text: 'A sample news point.', quote: 'Official sample wording for the news update.' }],
      whoIsAffected: [],
      startDates: [],
    },
  },
}));

import { CHECK_PROMPT, explainDocument, PROMPT, verifyExplanation } from './explain';
import { runExplanations } from './explainNews';
import { fetchNewsWithExplanations } from './newsWithExplanations';
import { fetchDocumentText } from './govukText';
import { OfficialNews } from '../components/OfficialNews';
import { apiClient } from '../services/apiClient';

const mockFetchOfficialNews = apiClient.fetchOfficialNews as jest.Mock;
const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const mockRedis = {
  incrby: jest.fn(),
  expire: jest.fn(),
};

const RULE_DATE_ONE = '2026-01-02T00:00:00Z';
const RULE_DATE_TWO = '2026-01-03T00:00:00Z';
const NEWS_DATE_ONE = '2026-12-20T10:00:00Z';
const NEWS_DATE_TWO = '2026-12-19T10:00:00Z';

function ok(payload: unknown) {
  return { ok: true, status: 200, json: async () => payload };
}

function rule(id: string, date = RULE_DATE_ONE) {
  return { title: `Rule ${id}`, base_path: `/rules/${id}`, public_updated_at: date };
}

function news(id: string, date = NEWS_DATE_ONE) {
  return {
    title: `News ${id}`,
    description: `Summary ${id}`,
    link: `/government/news/${id}`,
    public_timestamp: date,
    content_store_document_type: 'news_story',
  };
}

function documentText(id: string): string {
  return `Official document ${id} sets the fee at 1,000 pounds from March 2026 for all applicants.`;
}

function documentPaths(ids: string[]): Record<string, string> {
  const documents: Record<string, string> = {};
  for (const id of ids) {
    documents[`rules/${id}`] = `<p>${documentText(id)}</p>`;
    documents[`government/news/${id}`] = `<p>${documentText(id)}</p>`;
  }
  return documents;
}

function installFetch(options: {
  rules?: { title: string; base_path: string; public_updated_at: string }[];
  news?: {
    title: string;
    description: string;
    link: string;
    public_timestamp: string;
    content_store_document_type: string;
  }[];
  documents?: Record<string, string>;
}) {
  const calls: string[] = [];
  const documents = options.documents || {};
  const fetchMock = jest.fn(async (input: any) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith('https://www.gov.uk/api/search.json')) {
      return ok({ results: options.news || [] });
    }
    if (
      url ===
      'https://www.gov.uk/api/content/government/collections/immigration-rules-statement-of-changes'
    ) {
      return ok({ links: { documents: options.rules || [] } });
    }
    if (url.startsWith('https://www.gov.uk/api/content/')) {
      const path = url.slice('https://www.gov.uk/api/content/'.length);
      if (Object.prototype.hasOwnProperty.call(documents, path)) {
        return ok({ details: { body: documents[path] } });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }
    throw new Error(`Unexpected URL ${url}`);
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, calls };
}

function validReply(id: string) {
  return {
    stop_reason: 'end_turn',
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          what_changes: [
            {
              text: 'The fee is 1,000 pounds from March 2026.',
              quote: documentText(id),
            },
          ],
          who_is_affected: [],
          start_dates: [],
        }),
      },
    ],
  };
}

function replyForRequest(request: any) {
  const content = String(request.messages[0].content);
  const match = content.match(/Official document (\S+) sets/);
  return validReply(match ? match[1] : 'r1');
}

function storedNews() {
  return {
    'https://www.gov.uk/government/news/n1': {
      updatedAt: NEWS_DATE_TWO,
      explanation: null,
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreate.mockReset();
  mockAnthropic.mockReset().mockImplementation((config: any) => ({
    config,
    messages: {
      create: (request: any) => (request.system === CHECK_PROMPT ? mockCheck(request) : mockCreate(request)),
    },
  }));
  mockCheck.mockReset().mockResolvedValue({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"drop":[]}' }],
  });
  mockGetRedisClient.mockReset().mockReturnValue(mockRedis);
  mockGetFresh.mockReset().mockResolvedValue({});
  mockSet.mockReset().mockResolvedValue(undefined);
  mockRedis.incrby.mockReset();
  mockRedis.expire.mockReset().mockResolvedValue(1);
  process.env.ANTHROPIC_API_KEY = 'test-key';
  delete process.env.VERCEL_ENV;
  global.fetch = jest.fn() as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
});

test('test_1_quote_must_be_in_source_allowing_spacing_and_curly_quote_differences', () => {
  const source =
    'The fee is \u00a31,000 for each applicant. The \u201cnew\u201d rule applies to all workers.';
  const result = verifyExplanation(
    {
      what_changes: [
        {
          text: 'The fee is 1000 for each applicant.',
          quote: 'The  fee is \u00a31,000 for each applicant.',
        },
        {
          text: 'Something not present.',
          quote: 'This sentence is not in the source text at all.',
        },
        {
          text: 'The new rule applies to all workers.',
          quote: 'The "new" rule applies to all workers.',
        },
      ],
      who_is_affected: [],
      start_dates: [],
    },
    source
  );
  expect(result).not.toBeNull();
  expect(result!.whatChanges).toHaveLength(2);
  expect(result!.whatChanges.map(point => point.quote)).toEqual([
    'The  fee is \u00a31,000 for each applicant.',
    'The "new" rule applies to all workers.',
  ]);
});

test('test_2_number_or_month_missing_from_quote_drops_point', () => {
  const source = 'The fee will be 1,000 pounds from March 2026 for each applicant.';
  const result = verifyExplanation(
    {
      what_changes: [
        {
          text: 'The fee will be 2,000 pounds from March 2026.',
          quote: 'The fee will be 1,000 pounds from March 2026.',
        },
        {
          text: 'The fee will be 1,000 pounds from April.',
          quote: 'The fee will be 1,000 pounds from March 2026 for each applicant.',
        },
        {
          text: 'The fee will be 1,000 pounds from March.',
          quote: 'The fee will be 1,000 pounds from March 2026 for each applicant.',
        },
      ],
      who_is_affected: [],
      start_dates: [],
    },
    source
  );
  expect(result).not.toBeNull();
  expect(result!.whatChanges).toHaveLength(1);
  expect(result!.whatChanges[0].text).toBe('The fee will be 1,000 pounds from March.');
});

test('test_3_no_what_changes_left_returns_no_explanation', () => {
  expect(
    verifyExplanation(
      {
        what_changes: [
          {
            text: 'This is invented.',
            quote: 'This wording is nowhere in the official document.',
          },
        ],
        who_is_affected: [],
        start_dates: [],
      },
      'A short official document.'
    )
  ).toBeNull();
});

test('test_4_no_key_or_no_redis_makes_no_api_call_and_resolves', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const noKey = await runExplanations();
  expect(noKey).toEqual({ explained: 0, skipped: 'no-key' });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockAnthropic).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();

  process.env.ANTHROPIC_API_KEY = 'test-key';
  mockGetRedisClient.mockReturnValue(null);
  const noRedis = await runExplanations();
  expect(noRedis).toEqual({ explained: 0, skipped: 'no-redis' });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('test_5_per_run_cap_and_monthly_cap_stop_api_calls', async () => {
  const rules = [
    rule('r1', RULE_DATE_ONE),
    rule('r2', RULE_DATE_TWO),
    rule('r3', '2026-01-04T00:00:00Z'),
    rule('r4', '2026-01-05T00:00:00Z'),
    rule('r5', '2026-01-06T00:00:00Z'),
  ];
  const newsItems = Array.from({ length: 10 }, (_, index) =>
    news(`n${index + 1}`, `2026-12-${String(20 - index).padStart(2, '0')}T10:00:00Z`)
  );
  installFetch({
    rules,
    news: newsItems,
    documents: documentPaths([
      ...rules.map(item => item.base_path.slice('/rules/'.length)),
      ...newsItems.map(item => item.link.slice('/government/news/'.length)),
    ]),
  });
  let counter = 0;
  mockRedis.incrby.mockImplementation(async () => (counter += 2));
  mockCreate.mockImplementation(async (request: any) => {
    const content = String(request.messages[0].content);
    const match = content.match(/Official document (\S+) sets/);
    return validReply(match ? match[1] : 'r1');
  });

  const perRun = await runExplanations();
  expect(perRun).toEqual({ explained: 5, skipped: null });
  expect(mockCreate).toHaveBeenCalledTimes(5);
  expect(mockRedis.expire).toHaveBeenCalledWith(expect.stringMatching(/^news:explain-calls:/), 40 * 24 * 60 * 60);

  mockCreate.mockClear();
  mockSet.mockClear();
  mockGetFresh.mockResolvedValue({});
  mockRedis.incrby.mockReset().mockResolvedValue(42);
  const capped = await runExplanations();
  expect(capped).toEqual({ explained: 0, skipped: 'monthly-cap' });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('test_6_unchanged_items_are_not_called_again_and_changed_ones_are', async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE)],
    news: [news('n1', NEWS_DATE_ONE)],
    documents: documentPaths(['r1', 'n1']),
  });
  mockGetFresh.mockResolvedValue({
    'https://www.gov.uk/rules/r1': {
      updatedAt: RULE_DATE_ONE,
      explanation: {
        whatChanges: [{ text: 'Existing point.', quote: 'Existing quote that is long enough.' }],
        whoIsAffected: [],
        startDates: [],
      },
    },
    'https://www.gov.uk/government/news/n1': {
      updatedAt: NEWS_DATE_TWO,
      explanation: null,
    },
  });
  mockRedis.incrby.mockResolvedValue(2);
  mockCreate.mockResolvedValue(validReply('n1'));

  const result = await runExplanations();

  expect(result).toEqual({ explained: 1, skipped: null });
  expect(mockCreate).toHaveBeenCalledTimes(1);
  const calledUrls = (global.fetch as jest.Mock).mock.calls.map(call => String(call[0]));
  expect(calledUrls).not.toContain('https://www.gov.uk/api/content/rules/r1');
  expect(calledUrls).toContain('https://www.gov.uk/api/content/government/news/n1');
  const stored = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(stored['https://www.gov.uk/rules/r1'].updatedAt).toBe(RULE_DATE_ONE);
  expect(stored['https://www.gov.uk/government/news/n1'].updatedAt).toBe(NEWS_DATE_ONE);
  expect(stored['https://www.gov.uk/government/news/n1'].explanation).not.toBeNull();
});

test('test_7_refusal_max_tokens_and_api_errors_leave_official_news_intact', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE)],
    news: [news('n1', NEWS_DATE_ONE)],
    documents: documentPaths(['r1', 'n1']),
  });
  mockRedis.incrby.mockResolvedValue(1);

  mockCreate.mockResolvedValueOnce({ stop_reason: 'refusal', content: [] });
  mockGetFresh.mockResolvedValue({});
  const refusal = await runExplanations();
  expect(refusal).toEqual({ explained: 0, skipped: null });
  const refusalMap = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(refusalMap['https://www.gov.uk/rules/r1']).toEqual({
    updatedAt: RULE_DATE_ONE,
    explanation: null,
  });

  mockSet.mockClear();
  mockGetFresh.mockResolvedValue({});
  mockCreate.mockResolvedValueOnce({ stop_reason: 'max_tokens', content: [] });
  const truncated = await runExplanations();
  expect(truncated).toEqual({ explained: 0, skipped: null });
  expect(mockSet.mock.calls[mockSet.mock.calls.length - 1][1]['https://www.gov.uk/rules/r1'].explanation).toBeNull();

  mockSet.mockClear();
  mockGetFresh.mockResolvedValue({});
  mockCreate.mockRejectedValue(new Error('network down'));
  await expect(runExplanations()).resolves.toEqual({ explained: 0, skipped: null });
  const networkMap = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(networkMap['https://www.gov.uk/rules/r1']).toEqual({
    updatedAt: RULE_DATE_ONE,
    explanation: null,
    attempts: 1,
  });

  mockGetFresh.mockResolvedValue(refusalMap);
  const official = await fetchNewsWithExplanations();
  expect(official.news).toHaveLength(1);
  expect(official.news[0].title).toBe('News n1');
  expect(official.news[0].summary).toBe('Summary n1');
  expect(official.news[0].explanation).toBeUndefined();
});

test('test_8_request_shape_uses_model_schema_maxRetries_zero_and_no_sampling_controls', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE)],
    news: [news('n1', NEWS_DATE_ONE)],
    documents: documentPaths(['r1', 'n1']),
  });
  mockGetFresh.mockResolvedValue({
    'https://www.gov.uk/government/news/n1': {
      updatedAt: NEWS_DATE_ONE,
      explanation: null,
    },
  });
  mockRedis.incrby.mockResolvedValue(2);
  mockCreate.mockResolvedValue(validReply('r1'));

  await runExplanations();

  expect(mockAnthropic).toHaveBeenCalledWith({
    apiKey: 'test-key',
    maxRetries: 0,
    timeout: 90_000,
  });
  expect(mockCreate).toHaveBeenCalledTimes(1);
  const request = mockCreate.mock.calls[0][0];
  expect(request.model).toBe('claude-sonnet-5-6');
  expect(request.max_tokens).toBe(6000);
  expect(request.system).toBe(PROMPT);
  expect(request.messages).toEqual([
    {
      role: 'user',
      content: `Title: Rule r1\n\n<document>\n${documentText('r1')}\n</document>`,
    },
  ]);
  expect(request.output_config.effort).toBe('low');
  expect(request.output_config.format.type).toBe('json_schema');
  const schema = request.output_config.format.schema;
  expect(schema.type).toBe('object');
  expect(schema.additionalProperties).toBe(false);
  expect(schema.required).toEqual(['what_changes', 'who_is_affected', 'start_dates']);
  expect(schema.properties.what_changes.type).toBe('array');
  expect(schema.properties.what_changes.items.additionalProperties).toBe(false);
  expect(schema.properties.what_changes.items.required).toEqual(['text', 'quote']);
  expect(JSON.stringify(schema)).not.toMatch(/minLength|maxItems/);
  for (const key of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice']) {
    expect(request).not.toHaveProperty(key);
  }
});

test('test_9_samples_appear_only_in_preview_and_are_labelled', async () => {
  installFetch({
    rules: [{ title: 'Sample rule', base_path: '/rules/sample-rule', public_updated_at: RULE_DATE_ONE }],
    news: [
      {
        title: 'Sample news',
        description: 'Sample summary',
        link: '/government/news/sample-news',
        public_timestamp: NEWS_DATE_ONE,
        content_store_document_type: 'news_story',
      },
    ],
    documents: {},
  });
  mockGetFresh.mockResolvedValue({});

  process.env.VERCEL_ENV = 'preview';
  const preview = await fetchNewsWithExplanations();
  expect(preview.rules[0].explanation?.whatChanges[0].text).toBe('A sample point.');
  expect(preview.rules[0].explanationIsSample).toBe(true);
  expect(preview.news[0].explanation?.whatChanges[0].text).toBe('A sample news point.');
  expect(preview.news[0].explanationIsSample).toBe(true);

  delete process.env.VERCEL_ENV;
  const production = await fetchNewsWithExplanations();
  expect(production.rules[0].explanation).toBeUndefined();
  expect(production.rules[0].explanationIsSample).toBeUndefined();
  expect(production.news[0].explanation).toBeUndefined();
  expect(production.news[0].explanationIsSample).toBeUndefined();
});

test('test_10_official_news_page_shows_ai_label_and_no_start_date_line', async () => {
  mockFetchOfficialNews.mockResolvedValue({
    news: [
      {
        title: 'News with summary',
        summary: 'Official summary',
        date: NEWS_DATE_ONE,
        url: 'https://www.gov.uk/government/news/with-summary',
        type: 'News story',
        explanation: {
          whatChanges: [{ text: 'The rule changes.', quote: 'The rule changes for all applicants.' }],
          whoIsAffected: [],
          startDates: [],
        },
        explanationIsSample: true,
      },
    ],
    rules: [],
    checkedAt: '2026-12-23T06:05:00.000Z',
  });

  const { container } = render(React.createElement(OfficialNews));

  expect(await screen.findByText('News with summary')).toBeInTheDocument();
  const summary = screen.getByText('Plain English summary (AI)');
  const outerDetails = summary.closest('details') as HTMLDetailsElement;
  expect(outerDetails).not.toBeNull();
  expect(outerDetails.open).toBe(false);
  fireEvent.click(summary);

  expect(
    screen.getByText('Written by AI from the linked GOV.UK page. Not legal advice. Check the original.')
  ).toBeInTheDocument();
  expect(
    screen.getByText('Preview sample, not produced by the live system.')
  ).toBeInTheDocument();
  expect(screen.getByText('What changes')).toBeInTheDocument();
  expect(screen.queryByText('Who is affected')).not.toBeInTheDocument();
  expect(screen.getByText('When it starts')).toBeInTheDocument();
  expect(
    screen.getByText('We could not find a start date in this document.')
  ).toBeInTheDocument();
  expect(screen.getByText('Show the wording this comes from')).toBeInTheDocument();
  expect(container.textContent || '').toContain(
    'Titles and official summaries are copied word for word from GOV.UK.'
  );
});

test('test_11_document_text_uses_explanatory_memorandum_attachment', async () => {
  const url = 'https://www.gov.uk/government/publications/some-doc';
  const firstUrl = 'https://www.gov.uk/api/content/government/publications/some-doc';
  const memoUrl = 'https://www.gov.uk/api/content/government/publications/some-doc/em';
  const calls: string[] = [];
  global.fetch = jest.fn(async (input: any) => {
    const target = String(input);
    calls.push(target);
    if (target === firstUrl) {
      return ok({
        details: {
          body: '<p>Main document body that should not be used.</p>',
          attachments: [
            {
              attachment_type: 'html',
              title: 'Other attachment',
              url: '/government/publications/some-doc/other',
            },
            {
              attachment_type: 'html',
              title: 'Explanatory memorandum',
              url: '/government/publications/some-doc/em',
            },
            { attachment_type: 'pdf', title: 'PDF version', url: '/other.pdf' },
          ],
        },
      });
    }
    if (target === memoUrl) {
      return ok({
        details: {
          body: '<p>Explanatory memorandum body &amp; facts</p><p>Second paragraph.</p>',
        },
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }) as unknown as typeof fetch;

  const text = await fetchDocumentText(url);

  expect(calls).toEqual([firstUrl, memoUrl]);
  expect(text).toContain('Explanatory memorandum body & facts');
  expect(text).toContain('Second paragraph.');
  expect(text).not.toContain('Main document body');
  expect(text).toContain('\n\n');
});

test('explain_document_returns_null_without_key', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  await expect(explainDocument('Title', 'Some official document text.')).resolves.toBeNull();
  expect(mockAnthropic).not.toHaveBeenCalled();
});

test('explain_document_uses_only_end_turn_text_blocks', async () => {
  mockCreate.mockResolvedValue({
    stop_reason: 'end_turn',
    content: [
      { type: 'thinking', thinking: 'ignored' },
      {
        type: 'text',
        text: JSON.stringify({
          what_changes: [
            {
              text: 'The fee is 1,000 pounds from March 2026.',
              quote: documentText('x'),
            },
          ],
          who_is_affected: [],
          start_dates: [],
        }),
      },
    ],
  });
  const result = await explainDocument('Title', documentText('x'));
  expect(result?.whatChanges).toHaveLength(1);
  await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
});

test('test_2_number_words_and_digits_match_and_wrong_words_drop', () => {
  const source = 'The qualifying period will increase from five to ten years for this route.';
  const point = (text: string) => ({ text, quote: source });
  const result = verifyExplanation(
    {
      what_changes: [point('The wait goes from 5 to 10 years.'), point('The wait goes from five to twelve years.')],
      who_is_affected: [],
      start_dates: [],
    },
    source
  );
  expect(result?.whatChanges.map(p => p.text)).toEqual(['The wait goes from 5 to 10 years.']);
});

test('test_13_check_call_can_only_remove_points_and_failure_shows_nothing', async () => {
  mockCreate.mockResolvedValue(validReply('r1'));
  expect((await explainDocument('Rule r1', documentText('r1')))?.whatChanges).toHaveLength(1);

  mockCheck.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"drop":["c1"]}' }] });
  expect(await explainDocument('Rule r1', documentText('r1'))).toBeNull();

  mockCheck.mockResolvedValueOnce({ stop_reason: 'refusal', content: [] });
  expect(await explainDocument('Rule r1', documentText('r1'))).toBeNull();
});


test('test_14_check_reply_fails_closed_and_schema_lists_sent_ids', async () => {
  mockCreate.mockResolvedValue(validReply('r1'));
  mockCheck.mockResolvedValueOnce({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"drop":["c2"]}' }],
  });
  expect(await explainDocument('Rule r1', documentText('r1'))).toBeNull();

  const checkRequest = mockCheck.mock.calls[0][0];
  const schema = checkRequest.output_config.format.schema;
  expect(schema.properties.drop.items).toEqual({ type: 'string', enum: ['c1'] });

  mockCheck.mockResolvedValueOnce({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"drop":["c1","not-sent"]}' }],
  });
  expect(await explainDocument('Rule r1', documentText('r1'))).toBeNull();

  mockCheck.mockResolvedValueOnce({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"drop":[]}' }],
  });
  expect((await explainDocument('Rule r1', documentText('r1')))?.whatChanges).toHaveLength(1);
});

test('test_15_quote_over_250_and_text_over_400_are_rejected', () => {
  const longQuote = 'x'.repeat(251);
  const source = `${longQuote} Official wording for applicants.`;
  expect(
    verifyExplanation(
      {
        what_changes: [{ text: 'The rule applies.', quote: longQuote }],
        who_is_affected: [],
        start_dates: [],
      },
      source
    )
  ).toBeNull();

  const source2 = 'The fee is 1,000 pounds from March 2026 for all applicants.';
  expect(
    verifyExplanation(
      {
        what_changes: [{ text: 'a'.repeat(401), quote: source2 }],
        who_is_affected: [],
        start_dates: [],
      },
      source2
    )
  ).toBeNull();
  expect(
    verifyExplanation(
      {
        what_changes: [{ text: 'a'.repeat(400), quote: source2 }],
        who_is_affected: [],
        start_dates: [],
      },
      source2
    )?.whatChanges
  ).toHaveLength(1);
});

test('test_16_failed_document_fetch_is_retried_twice_then_left_without_blocking_others', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE), rule('r2', RULE_DATE_TWO)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: { 'rules/r2': `<p>${documentText('r2')}</p>` },
  });
  mockGetFresh.mockResolvedValue(storedNews());
  mockRedis.incrby.mockResolvedValue(2);
  mockCreate.mockImplementation(async (request: any) => replyForRequest(request));

  expect(await runExplanations()).toEqual({ explained: 1, skipped: null });
  const map1 = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(map1['https://www.gov.uk/rules/r1']).toEqual({
    updatedAt: RULE_DATE_ONE,
    explanation: null,
    attempts: 1,
  });
  expect(map1['https://www.gov.uk/rules/r2'].explanation).not.toBeNull();

  mockGetFresh.mockResolvedValue(map1);
  mockSet.mockClear();
  expect(await runExplanations()).toEqual({ explained: 0, skipped: null });
  const map2 = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(map2['https://www.gov.uk/rules/r1'].attempts).toBe(2);

  installFetch({
    rules: [rule('r1', RULE_DATE_ONE), rule('r2', RULE_DATE_TWO), rule('r3', '2026-01-04T00:00:00Z')],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: {
      'rules/r2': `<p>${documentText('r2')}</p>`,
      'rules/r3': `<p>${documentText('r3')}</p>`,
    },
  });
  mockGetFresh.mockResolvedValue(map2);
  mockSet.mockClear();
  mockCreate.mockClear();
  expect(await runExplanations()).toEqual({ explained: 1, skipped: null });
  expect(mockCreate).toHaveBeenCalledTimes(1);
  const urls = (global.fetch as jest.Mock).mock.calls.map(call => String(call[0]));
  expect(urls.some(url => url.includes('/api/content/rules/r1'))).toBe(false);
  expect(urls.some(url => url.includes('/api/content/rules/r3'))).toBe(true);
});

test('test_17_non_fatal_api_error_records_attempts_and_stops_after_two', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: documentPaths(['r1']),
  });
  mockGetFresh.mockResolvedValue(storedNews());
  mockRedis.incrby.mockResolvedValue(2);
  mockCreate.mockRejectedValue(Object.assign(new Error('server error'), { status: 500 }));

  expect(await runExplanations()).toEqual({ explained: 0, skipped: null });
  const map1 = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(map1['https://www.gov.uk/rules/r1']).toEqual({
    updatedAt: RULE_DATE_ONE,
    explanation: null,
    attempts: 1,
  });

  mockGetFresh.mockResolvedValue(map1);
  expect(await runExplanations()).toEqual({ explained: 0, skipped: null });
  const map2 = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(map2['https://www.gov.uk/rules/r1'].attempts).toBe(2);

  mockGetFresh.mockResolvedValue(map2);
  mockSet.mockClear();
  mockCreate.mockClear();
  expect(await runExplanations()).toEqual({ explained: 0, skipped: null });
  expect(mockSet).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
});

test('test_18_document_over_80000_characters_makes_no_call', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: { 'rules/r1': `<p>${'a'.repeat(80_001)}</p>` },
  });
  mockGetFresh.mockResolvedValue(storedNews());

  expect(await runExplanations()).toEqual({ explained: 0, skipped: null });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockRedis.incrby).not.toHaveBeenCalled();
  const stored = mockSet.mock.calls[mockSet.mock.calls.length - 1][1];
  expect(stored['https://www.gov.uk/rules/r1']).toEqual({
    updatedAt: RULE_DATE_ONE,
    explanation: null,
  });
});

test('test_19_401_stops_the_run', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE), rule('r2', RULE_DATE_TWO)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: documentPaths(['r1', 'r2']),
  });
  mockGetFresh.mockResolvedValue(storedNews());
  mockRedis.incrby.mockResolvedValue(2);
  mockCreate.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));

  expect(await runExplanations()).toEqual({ explained: 0, skipped: 'api-error' });
  expect(mockCreate).toHaveBeenCalledTimes(1);
  expect(mockSet).not.toHaveBeenCalled();
});

test('test_20_counter_error_stops_the_run', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE), rule('r2', RULE_DATE_TWO)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: documentPaths(['r1', 'r2']),
  });
  mockGetFresh.mockResolvedValue(storedNews());
  mockRedis.incrby.mockRejectedValue(new Error('counter down'));

  expect(await runExplanations()).toEqual({ explained: 0, skipped: 'counter-error' });
  expect(mockCreate).not.toHaveBeenCalled();
  expect(mockSet).not.toHaveBeenCalled();
});

test('test_21_persist_failure_stops_the_run', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_ONE), rule('r2', RULE_DATE_TWO)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: documentPaths(['r1', 'r2']),
  });
  mockGetFresh.mockResolvedValue(storedNews());
  mockRedis.incrby.mockResolvedValue(2);
  mockCreate.mockImplementation(async (request: any) => replyForRequest(request));
  mockSet.mockRejectedValue(new Error('redis write down'));

  expect(await runExplanations()).toEqual({ explained: 1, skipped: 'storage-error' });
  expect(mockCreate).toHaveBeenCalledTimes(1);
});

test('test_22_preview_skips_explanations', async () => {
  process.env.VERCEL_ENV = 'preview';
  expect(await runExplanations()).toEqual({ explained: 0, skipped: 'preview' });
  expect(mockGetFresh).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('test_23_time_budget_stops_starting_new_documents', async () => {
  installFetch({
    rules: [rule('r1', RULE_DATE_TWO), rule('r2', RULE_DATE_ONE)],
    news: [news('n1', NEWS_DATE_TWO)],
    documents: documentPaths(['r1', 'r2']),
  });
  mockGetFresh.mockResolvedValue(storedNews());
  mockRedis.incrby.mockResolvedValue(2);
  let now = 1_000_000;
  const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockCreate.mockImplementation(async (request: any) => {
    now += 100_000;
    return replyForRequest(request);
  });
  try {
    expect(await runExplanations()).toEqual({ explained: 1, skipped: 'time-budget' });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const urls = (global.fetch as jest.Mock).mock.calls.map(call => String(call[0]));
    expect(urls.some(url => url.includes('/api/content/rules/r1'))).toBe(true);
    expect(urls.some(url => url.includes('/api/content/rules/r2'))).toBe(false);
  } finally {
    spy.mockRestore();
  }
});
