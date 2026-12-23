/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import { DRAFT_PROMPT, CHECK_PROMPT, OMIT_PROMPT } from './prompts.js';
import { ModelError } from './models.js';
import { officialStart } from './officialStart.js';
import type { ChangeUnit, OfficialDoc } from './types.js';
import { splitRules } from './sources.js';
import { checkerChain, writerChain } from './chains.js';
import { writeCard, writerReady } from './write.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const ANTHROPIC_KEY = 'test-anthropic-key';

function useKeys() {
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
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

function lineIds(user: string): string[] {
  return [...user.matchAll(/^(l\d+):/gm)].map(match => match[1]);
}

function checkerReply(ids: string[], bad: Set<string> = new Set()): unknown {
  return {
    lines: ids.map(id => ({
      id,
      group: 'people affected',
      conditions: 'none',
      status: 'starts later',
      verdict: bad.has(id) ? 'bad' : 'ok',
    })),
  };
}

function simpleUnit(overrides: Partial<ChangeUnit> = {}): ChangeUnit {
  return {
    key: 'https://www.gov.uk/government/publications/example#rule',
    docUrl: 'https://www.gov.uk/government/publications/example',
    url: 'https://www.gov.uk/government/publications/example/memo',
    docTitle: 'Statement of changes to the Immigration Rules: HC 1',
    kind: 'statement',
    published: '2026-12-10',
    updatedAt: '2026-12-10T00:00:00.000Z',
    heading: 'Example statement',
    description: '',
    text: 'The government sets out its plans for the coming year in this written statement.',
    startText: '',
    ruleDates: [],
    ...overrides,
  };
}

function draftReply(): unknown {
  return {
    headline: {
      text: 'The statement sets out plans for the year.',
      quote: 'The government sets out its plans for the coming year',
    },
    what_changes: [],
    who_is_affected: [],
    dates: [],
    category: 'General',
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
  jest.restoreAllMocks();
});

test('test_4_write_card_drops_bad_lines_keeps_official_start_and_replaces_wrong_start', async () => {
  useKeys();
  expect(writerReady()).toBe(true);

  const hc1691 = fixtureUnits('hc1691', '2026-03-05');
  const unit = hc1691.find(candidate => candidate.heading === 'Change to English language requirements');
  expect(unit).toBeDefined();
  const target = unit as ChangeUnit;
  const start = officialStart(target);
  expect(start?.date).toBe('2027-03-26');

  const ask = jest.fn();
  ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        headline: {
          text: 'English language requirement for settlement rises to B2.',
          quote: 'This change increases the English language requirement for settlement to B2 level',
        },
        what_changes: [
          {
            text: 'The English language requirement for settlement increases to B2 level.',
            quote: 'This change increases the English language requirement for settlement to B2 level',
          },
          {
            text: 'The existing requirement is at B1 level for some routes.',
            quote: 'where the existing requirement is at B1 level',
          },
        ],
        who_is_affected: [
          {
            text: 'This applies to people applying for settlement in the UK.',
            quote: 'The changes will therefore apply to those already on a pathway to settlement in the UK',
          },
        ],
        dates: [
          {
            date: '2026-03-05',
            event: 'Rules start for visa nationals',
            kind: 'starts',
            quote: 'those changes will come into effect at 1500 GMT on 5 March 2026',
          },
        ],
        category: 'Work',
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [] };
    }
    expect(request.system).toBe(CHECK_PROMPT);
    const ids = lineIds(request.user);
    expect(ids).toEqual(['l1', 'l2', 'l3', 'l4']);
    return checkerReply(ids, new Set(['l3', 'l4']));
  });

  const result = await writeCard([target], ask as unknown as typeof import('./models.js').askModel);
  expect(result).not.toBeNull();
  expect(result?.writer).toBe('claude-sonnet-5-6');
  expect(result?.draft.headline.text).toBe(
    'English language requirement for settlement rises to B2.'
  );
  expect(result?.draft.whatChanges).toHaveLength(1);
  expect(result?.draft.whatChanges[0].text).toContain('increases to B2 level');
  expect(result?.draft.whoIsAffected).toEqual([]);
  expect(result?.draft.dates).toHaveLength(1);
  expect(result?.draft.dates[0]).toMatchObject({
    date: '2027-03-26',
    event: 'Change starts',
    kind: 'starts',
    unitKey: target.key,
  });
  expect(result?.draft.dates.some(date => date.date === '2026-03-05')).toBe(false);

  expect(ask.mock.calls[0][0]).toBe('claude-sonnet-5-6');
  expect(ask.mock.calls[1][0]).toBe('claude-sonnet-5-6');
  expect(ask.mock.calls[1][1]).toMatchObject({ system: OMIT_PROMPT });
  expect(ask.mock.calls[2][0]).toBe('claude-haiku-5-5');
});

test('test_5_bad_checker_ids_give_null_and_checker_is_never_writer', async () => {
  useKeys();
  for (const writer of writerChain()) {
    for (const checker of checkerChain()) {
      if (checker !== writer) continue;
      expect(checkerChain().filter(candidate => candidate !== writer)).not.toContain(checker);
    }
  }

  const unit = simpleUnit();
  const replies: unknown[] = [
    { lines: [{ id: 'l1', group: '', conditions: '', status: '', verdict: 'ok' }] },
    {
      lines: [
        { id: 'l1', group: '', conditions: '', status: '', verdict: 'ok' },
        { id: 'l1', group: '', conditions: '', status: '', verdict: 'ok' },
      ],
    },
    {
      lines: [
        { id: 'l1', group: '', conditions: '', status: '', verdict: 'ok' },
        { id: 'l9', group: '', conditions: '', status: '', verdict: 'ok' },
      ],
    },
  ];

  for (const bad of replies) {
    const ask = jest.fn();
    ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
      if (request.system === DRAFT_PROMPT) {
        return {
          ...(draftReply() as Record<string, unknown>),
          what_changes: [
            {
              text: 'The statement sets out plans for the year.',
              quote: 'The government sets out its plans for the coming year',
            },
          ],
        };
      }
      if (request.system === OMIT_PROMPT) {
        return { missing: [] };
      }
      return bad;
    });
    const result = await writeCard([unit], ask as unknown as typeof import('./models.js').askModel);
    expect(result).toBeNull();
  }

  const validAsk = jest.fn();
  validAsk.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        ...(draftReply() as Record<string, unknown>),
        what_changes: [
          {
            text: 'The statement sets out plans for the year.',
            quote: 'The government sets out its plans for the coming year',
          },
        ],
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [] };
    }
    return checkerReply(lineIds(request.user));
  });
  const valid = await writeCard([unit], validAsk as unknown as typeof import('./models.js').askModel);
  expect(valid).not.toBeNull();
  expect(validAsk.mock.calls[0][0]).toBe('claude-sonnet-5-6');
  expect(validAsk.mock.calls[1][0]).toBe('claude-sonnet-5-6');
  expect(validAsk.mock.calls[1][1]).toMatchObject({ system: OMIT_PROMPT });
  expect(validAsk.mock.calls[2][0]).toBe('claude-haiku-5-5');
  expect(validAsk.mock.calls[2][0]).not.toBe(validAsk.mock.calls[0][0]);
});

test('test_6_statement_no_change_and_failures', async () => {
  useKeys();
  const unit = simpleUnit();
  const ask = jest.fn();
  ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) return draftReply();
    return checkerReply(lineIds(request.user));
  });

  const empty = await writeCard([unit], ask as unknown as typeof import('./models.js').askModel);
  expect(empty).not.toBeNull();
  expect(empty?.draft.whatChanges).toEqual([]);
  expect(empty?.draft.headline.text).toBe('The statement sets out plans for the year.');

  const failAsk = jest.fn();
  failAsk.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        ...(draftReply() as Record<string, unknown>),
        what_changes: [
          {
            text: 'The statement sets out plans for the year.',
            quote: 'The government sets out its plans for the coming year',
          },
        ],
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [] };
    }
    const ids = lineIds(request.user);
    return checkerReply(ids, new Set(ids.slice(1)));
  });
  const failed = await writeCard([unit], failAsk as unknown as typeof import('./models.js').askModel);
  expect(failed).toBeNull();

  const noCall = jest.fn();
  const huge = simpleUnit({ text: 'a'.repeat(60_001) });
  const tooLong = await writeCard([huge], noCall as unknown as typeof import('./models.js').askModel);
  expect(tooLong).toBeNull();
  expect(noCall).not.toHaveBeenCalled();

  const error = new ModelError('temporary', 'temporary: timeout');
  const errorAsk = jest.fn().mockRejectedValue(error);
  await expect(
    writeCard([unit], errorAsk as unknown as typeof import('./models.js').askModel)
  ).rejects.toBe(error);
});

it('drops a point quoted only from the start section of the document', async () => {
  const unit = {
    key: 'u#a', docUrl: 'u', url: 'u', docTitle: 'HC 1', kind: 'rules' as const, published: '2026-03-05',
    updatedAt: '2026-03-05', heading: 'Youth quotas', description: '',
    text: 'New youth mobility quotas for 2026 replace the quotas for 2025.',
    startText: 'A visit visa requirement for nationals of Example starts on 5 March 2026.', ruleDates: [],
  };
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const ask = jest.fn(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        headline: { text: 'Visit visa needed for Example', quote: 'A visit visa requirement for nationals of Example' },
        what_changes: [
          { text: 'New quotas for 2026 replace the 2025 quotas.', quote: 'New youth mobility quotas for 2026 replace the quotas for 2025.' },
          { text: 'Nationals of Example need a visit visa.', quote: 'A visit visa requirement for nationals of Example' },
        ],
        who_is_affected: [], dates: [], category: 'Work',
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [] };
    }
    return { lines: [...request.user.matchAll(/^(l\d+):/gm)].map(m => ({ id: m[1], verdict: 'ok' })) };
  });
  const result = await writeCard([unit], ask as never);
  delete process.env.ANTHROPIC_API_KEY;
  expect(result?.draft.whatChanges.map(p => p.text)).toEqual(['New quotas for 2026 replace the 2025 quotas.']);
  expect(result?.draft.headline.text).toBe('');
});

test('test_1_omission_point_with_good_quote_is_added_after_writer_points_and_checked', async () => {
  useKeys();
  const text =
    'The fee rises to 1000 pounds from 1 May 2027. Applicants who miss the deadline must leave the UK within 14 days.';
  const unit = simpleUnit({ text });
  const writerPoint = {
    text: 'The fee rises to 1000 pounds from 1 May 2027.',
    quote: 'The fee rises to 1000 pounds from 1 May 2027.',
  };
  const omissionPoint = {
    text: 'Applicants who miss the deadline must leave the UK within 14 days.',
    quote: 'Applicants who miss the deadline must leave the UK within 14 days.',
  };
  const ask = jest.fn();
  ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        headline: {
          text: 'The application fee rises for applicants.',
          quote: 'The fee rises to 1000 pounds from 1 May 2027.',
        },
        what_changes: [writerPoint],
        who_is_affected: [],
        dates: [],
        category: 'Work',
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [omissionPoint] };
    }
    expect(request.system).toBe(CHECK_PROMPT);
    return checkerReply(lineIds(request.user));
  });
  const result = await writeCard([unit], ask as unknown as typeof import('./models.js').askModel);
  expect(result?.draft.whatChanges.map(point => point.text)).toEqual([
    writerPoint.text,
    omissionPoint.text,
  ]);
  const checkerCall = ask.mock.calls.find(call => call[1].system === CHECK_PROMPT);
  expect(checkerCall?.[1].user).toContain(omissionPoint.text);
  expect(checkerCall?.[1].user).toMatch(/^l3: /m);
});

test('test_2_bad_omission_points_are_dropped_and_card_still_written', async () => {
  useKeys();
  const text =
    'The application fee is 500 pounds for workers. The application fee is charged to workers who apply. The change applies to everyone who applies.';
  const startText = 'A separate rule applies to dependants from 1 June 2027.';
  const unit = simpleUnit({ text, startText });
  const writerPoint = {
    text: 'The application fee is 500 pounds for workers.',
    quote: 'The application fee is 500 pounds for workers.',
  };
  const ask = jest.fn();
  ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        headline: {
          text: 'The application fee is 500 pounds for workers.',
          quote: 'The application fee is 500 pounds for workers.',
        },
        what_changes: [writerPoint],
        who_is_affected: [],
        dates: [],
        category: 'Work',
      };
    }
    if (request.system === OMIT_PROMPT) {
      return {
        missing: [
          {
            text: 'The application fee is 900 pounds for workers.',
            quote: 'This quote is not anywhere in the official text.',
          },
          {
            text: 'Applicants must pay 500 pounds within 30 days.',
            quote: 'The application fee is charged to workers who apply.',
          },
          {
            text: 'A separate rule applies to dependants from 1 June 2027.',
            quote: 'A separate rule applies to dependants from 1 June 2027.',
          },
        ],
      };
    }
    return checkerReply(lineIds(request.user));
  });
  const result = await writeCard([unit], ask as unknown as typeof import('./models.js').askModel);
  expect(result).not.toBeNull();
  expect(result?.draft.whatChanges.map(point => point.text)).toEqual([writerPoint.text]);
});

test('test_3_omission_point_called_bad_by_checker_is_dropped', async () => {
  useKeys();
  const text =
    'The fee rises to 1000 pounds from 1 May 2027. Applicants who miss the deadline must leave the UK within 14 days.';
  const unit = simpleUnit({ text });
  const writerPoint = {
    text: 'The fee rises to 1000 pounds from 1 May 2027.',
    quote: 'The fee rises to 1000 pounds from 1 May 2027.',
  };
  const omissionPoint = {
    text: 'Applicants who miss the deadline must leave the UK within 14 days.',
    quote: 'Applicants who miss the deadline must leave the UK within 14 days.',
  };
  const ask = jest.fn();
  ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        headline: {
          text: 'The application fee rises for applicants.',
          quote: 'The fee rises to 1000 pounds from 1 May 2027.',
        },
        what_changes: [writerPoint],
        who_is_affected: [],
        dates: [],
        category: 'Work',
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [omissionPoint] };
    }
    return checkerReply(lineIds(request.user), new Set(['l3']));
  });
  const result = await writeCard([unit], ask as unknown as typeof import('./models.js').askModel);
  expect(result).not.toBeNull();
  expect(result?.draft.whatChanges.map(point => point.text)).toEqual([writerPoint.text]);
});

test('test_4_omission_uses_writer_model_and_is_skipped_without_changes', async () => {
  useKeys();
  const unit = simpleUnit({ text: 'The fee rises to 1000 pounds from 1 May 2027.' });
  const point = {
    text: 'The fee rises to 1000 pounds from 1 May 2027.',
    quote: 'The fee rises to 1000 pounds from 1 May 2027.',
  };
  const ask = jest.fn();
  ask.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return {
        headline: {
          text: 'The application fee rises for applicants.',
          quote: 'The fee rises to 1000 pounds from 1 May 2027.',
        },
        what_changes: [point],
        who_is_affected: [],
        dates: [],
        category: 'Work',
      };
    }
    if (request.system === OMIT_PROMPT) {
      return { missing: [] };
    }
    return checkerReply(lineIds(request.user));
  });
  const result = await writeCard([unit], ask as unknown as typeof import('./models.js').askModel);
  expect(result).not.toBeNull();
  const omitCall = ask.mock.calls.find(call => call[1].system === OMIT_PROMPT);
  expect(omitCall).toBeDefined();
  expect(omitCall?.[0]).toBe('claude-sonnet-5-6');
  expect(omitCall?.[0]).not.toBe('claude-haiku-5-5');
  expect(omitCall?.[1].effort).toBe('medium');

  const noChangeAsk = jest.fn();
  noChangeAsk.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      return draftReply();
    }
    return checkerReply(lineIds(request.user));
  });
  const noChange = await writeCard(
    [simpleUnit()],
    noChangeAsk as unknown as typeof import('./models.js').askModel
  );
  expect(noChange).not.toBeNull();
  expect(noChangeAsk.mock.calls.some(call => call[1].system === OMIT_PROMPT)).toBe(false);
});

test('test_5_wrong_omission_reply_gives_null_and_model_errors_go_up', async () => {
  useKeys();
  const unit = simpleUnit({ text: 'The fee rises to 1000 pounds from 1 May 2027.' });
  const point = {
    text: 'The fee rises to 1000 pounds from 1 May 2027.',
    quote: 'The fee rises to 1000 pounds from 1 May 2027.',
  };
  const draftWithPoint = () => ({
    headline: {
      text: 'The application fee rises for applicants.',
      quote: 'The fee rises to 1000 pounds from 1 May 2027.',
    },
    what_changes: [point],
    who_is_affected: [],
    dates: [],
    category: 'Work',
  });

  const wrongAsk = jest.fn();
  wrongAsk.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) return draftWithPoint();
    if (request.system === OMIT_PROMPT) return { missing: [{ text: 'Only text.' }] };
    return checkerReply(lineIds(request.user));
  });
  expect(
    await writeCard([unit], wrongAsk as unknown as typeof import('./models.js').askModel)
  ).toBeNull();

  for (const kind of ['cap', 'rate-limit'] as const) {
    const error = new ModelError(kind, `${kind}: test`);
    const errorAsk = jest.fn();
    errorAsk.mockImplementation(async (_model: string, request: { system: string; user: string }) => {
      if (request.system === DRAFT_PROMPT) return draftWithPoint();
      if (request.system === OMIT_PROMPT) throw error;
      return checkerReply(lineIds(request.user));
    });
    await expect(
      writeCard([unit], errorAsk as unknown as typeof import('./models.js').askModel)
    ).rejects.toBe(error);
  }
});
