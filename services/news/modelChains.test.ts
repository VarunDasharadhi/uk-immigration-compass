/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
jest.mock('../../data/news-models.json', () => ({
  __esModule: true,
  default: { freeWriters: [] as string[], freeCheckers: [] as string[], claudeWriter: true },
}));

import modelsConfig from '../../data/news-models.json';
import { checkerChain, writerChain } from './chains.js';
import { ModelError, isModelId } from './models.js';
import { processDocuments } from './run.js';
import { CHECK_PROMPT, DRAFT_PROMPT, OMIT_PROMPT } from './prompts.js';
import { findSame } from './same.js';
import type { Ask } from './write.js';
import { writeCard, writerReady } from './write.js';
import type { CardStore, ChangeUnit, NewsState, OfficialDoc, StoredCard } from './types.js';

const originalEnv = { ...process.env };

const config = modelsConfig as unknown as {
  freeWriters: string[];
  freeCheckers: string[];
  claudeWriter: boolean;
};

const QWEN = '@cf/qwen/qwen3.8-27b';
const CF_GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const OPENROUTER_GLM = 'z-ai/glm-5.3:free';
const OPENROUTER_NEMOTRON = 'nvidia/nemotron-3-ultra-550b-a55b:free';

const SOURCE_TEXT =
  'The government sets out its plans for the coming year in this written statement. Workers may apply from 1 May 2027.';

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
    text: SOURCE_TEXT,
    startText: '',
    ruleDates: [],
    ...overrides,
  };
}

function validDraft(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    headline: {
      text: 'The statement sets out plans for the year.',
      quote: 'The government sets out its plans for the coming year',
    },
    what_changes: [],
    who_is_affected: [],
    dates: [],
    category: 'General',
    ...extra,
  };
}

function lineIds(user: string): string[] {
  return [...user.matchAll(/^(l\d+):/gm)].map(match => match[1]);
}

function checkerReply(user: string, bad: Set<string> = new Set()): unknown {
  const ids = lineIds(user);
  return {
    lines: ids.map(id => ({
      id,
      group: 'people affected',
      conditions: 'none',
      status: 'announced plan',
      verdict: bad.has(id) ? 'bad' : 'ok',
    })),
  };
}

function setClaudeKeys(): void {
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
}

function setFreeKeys(): void {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_WORKERS_AI_TOKEN = 'test-cloudflare-token';
  process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
}

function resetConfig(): void {
  config.freeWriters = [];
  config.freeCheckers = [];
  config.claudeWriter = true;
}

beforeEach(() => {
  resetConfig();
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  delete process.env.CLOUDFLARE_WORKERS_AI_TOKEN;
  delete process.env.OPENROUTER_API_KEY;
});

afterEach(() => {
  resetConfig();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  jest.restoreAllMocks();
});

test('test_1_empty_config_calls_only_claude', async () => {
  setClaudeKeys();
  expect(writerChain()).toEqual(['claude-sonnet-5-6']);
  expect(checkerChain()).toEqual(['claude-haiku-5-5']);

  const ask = jest.fn(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) return validDraft();
    expect(request.system).toBe(CHECK_PROMPT);
    return checkerReply(request.user);
  });
  const result = await writeCard([simpleUnit()], ask as unknown as Ask);
  expect(result?.writer).toBe('claude-sonnet-5-6');
  expect(ask.mock.calls.map(call => call[0])).toEqual([
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
  ]);
});

test('test_2_free_writer_rate_limit_then_fatal_then_failing_card_then_claude_writes', async () => {
  config.freeWriters = [QWEN, CF_GEMMA, OPENROUTER_NEMOTRON];
  config.claudeWriter = true;
  setFreeKeys();
  setClaudeKeys();

  const ask = jest.fn(async (model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) {
      if (model === QWEN) throw new ModelError('rate-limit', 'rate-limit: 429');
      if (model === CF_GEMMA) throw new ModelError('fatal', 'fatal: 403');
      if (model === OPENROUTER_NEMOTRON) {
        return validDraft({
          what_changes: [
            {
              text: 'A fee rises for every applicant.',
              quote: 'The fee will rise for every applicant in the country',
            },
          ],
        });
      }
      return validDraft();
    }
    if (request.system === OMIT_PROMPT) return { missing: [] };
    return checkerReply(request.user);
  });

  const result = await writeCard([simpleUnit()], ask as unknown as Ask);
  expect(result?.writer).toBe('claude-sonnet-5-6');
  expect(ask.mock.calls.map(call => call[0])).toEqual([
    QWEN,
    CF_GEMMA,
    OPENROUTER_NEMOTRON,
    OPENROUTER_NEMOTRON,
    'claude-haiku-5-5',
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
  ]);
});

test('test_3_all_writers_fail_returns_null_and_keeps_official_text', async () => {
  config.freeWriters = [QWEN];
  config.claudeWriter = true;
  setFreeKeys();
  setClaudeKeys();

  const ask = jest.fn(async (model: string) => {
    if (model === QWEN) return null;
    if (model === 'claude-sonnet-5-6') return validDraft({ category: 'Not a category' });
    return null;
  });
  expect(await writeCard([simpleUnit()], ask as unknown as Ask)).toBeNull();

  const doc: OfficialDoc = {
    url: 'https://www.gov.uk/government/news/example',
    title: 'Example change',
    description: 'Official summary of the change.',
    kind: 'news',
    published: '2026-12-10',
    updatedAt: '2026-12-10T00:00:00.000Z',
  };
  const unit = simpleUnit({
    key: `${doc.url}#example`,
    docUrl: doc.url,
    url: doc.url,
    docTitle: doc.title,
    kind: 'news',
    heading: doc.title,
    description: doc.description,
    text: 'Official text of the change.',
  });
  const store: CardStore = { cards: [], checkedAt: '' };
  const state: NewsState = { units: {}, docs: {} };
  const result = await processDocuments({
    since: '2025-12-23',
    store,
    state,
    save: jest.fn(),
    deps: {
      listDocuments: async () => [doc],
      fetchUnits: async () => [unit],
      writeCard: units => writeCard(units, ask as unknown as Ask),
      findSame: async () => ({ result: 'new' }),
      writerReady,
      now: () => new Date('2026-12-23T12:00:00.000Z'),
    },
    budget: { deadlineMs: 10_000_000, maxUnits: 10_000 },
  });
  expect(result.added).toBe(1);
  expect(store.cards).toHaveLength(1);
  expect(store.cards[0].writer).toBeNull();
  expect(store.cards[0].whatChanges).toEqual([]);
  expect(store.cards[0].officialText).toBe('Official summary of the change.');
});

test('test_4_a_model_never_checks_its_own_draft', async () => {
  config.freeWriters = [QWEN];
  config.freeCheckers = [QWEN];
  setFreeKeys();
  setClaudeKeys();
  expect(writerChain()).toEqual([QWEN, 'claude-sonnet-5-6']);
  expect(checkerChain()).toEqual([QWEN, 'claude-haiku-5-5']);

  const ask = jest.fn(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) return validDraft();
    return checkerReply(request.user);
  });
  const result = await writeCard([simpleUnit()], ask as unknown as Ask);
  expect(result?.writer).toBe(QWEN);
  expect(ask.mock.calls.map(call => call[0])).toEqual([
    QWEN,
    'claude-haiku-5-5',
  ]);

  delete process.env.ANTHROPIC_API_KEY;
  config.freeWriters = [QWEN];
  config.freeCheckers = [QWEN];
  const noClaudeAsk = jest.fn(async (_model: string, request: { system: string }) => {
    if (request.system === DRAFT_PROMPT) return validDraft();
    return checkerReply('l1: never reached');
  });
  expect(await writeCard([simpleUnit()], noClaudeAsk as unknown as Ask)).toBeNull();
  expect(noClaudeAsk.mock.calls.map(call => call[0])).toEqual([QWEN]);
});

test('test_5_checker_falls_through_on_broken_reply_but_not_on_bad_verdict', async () => {
  config.freeCheckers = [QWEN];
  setFreeKeys();
  setClaudeKeys();

  const draft = validDraft({
    who_is_affected: [
      {
        text: 'Workers may apply from 1 May 2027.',
        quote: 'Workers may apply from 1 May 2027.',
      },
    ],
  });

  const brokenAsk = jest.fn(async (model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) return draft;
    if (model === QWEN) return { lines: [{ id: 'wrong-id', verdict: 'ok' }] };
    return checkerReply(request.user);
  });
  const brokenResult = await writeCard([simpleUnit()], brokenAsk as unknown as Ask);
  expect(brokenResult?.writer).toBe('claude-sonnet-5-6');
  expect(brokenResult?.draft.whoIsAffected).toHaveLength(1);
  expect(brokenAsk.mock.calls.map(call => call[0])).toEqual([
    'claude-sonnet-5-6',
    QWEN,
    'claude-haiku-5-5',
  ]);

  const badAsk = jest.fn(async (_model: string, request: { system: string; user: string }) => {
    if (request.system === DRAFT_PROMPT) return draft;
    const ids = lineIds(request.user);
    const bad = new Set(ids.slice(1));
    return checkerReply(request.user, bad);
  });
  const badResult = await writeCard([simpleUnit()], badAsk as unknown as Ask);
  expect(badResult?.writer).toBe('claude-sonnet-5-6');
  expect(badResult?.draft.whoIsAffected).toEqual([]);
  expect(badAsk.mock.calls.map(call => call[0])).toEqual([
    'claude-sonnet-5-6',
    QWEN,
  ]);
});

function makeCard(id: string): StoredCard {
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
  };
}

test('test_6_two_different_models_must_agree_when_comparing', async () => {
  config.freeCheckers = [QWEN];
  setFreeKeys();
  setClaudeKeys();
  const unit = simpleUnit({
    text: 'The Skilled Worker settlement rules change how workers qualify for settlement in the UK.',
  });
  const card = makeCard('card-1');

  const agreeAsk = jest
    .fn()
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'first' })
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'second' });
  await expect(findSame(unit, [card], agreeAsk as unknown as Ask)).resolves.toEqual({
    result: 'same',
    cardId: 'card-1',
  });
  expect(agreeAsk.mock.calls.map(call => call[0])).toEqual([QWEN, 'claude-haiku-5-5']);

  const disagreeAsk = jest
    .fn()
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'first' })
    .mockResolvedValueOnce({ same_as: 'other-card', reason: 'second' });
  await expect(findSame(unit, [card], disagreeAsk as unknown as Ask)).resolves.toEqual({
    result: 'unsure',
  });
  expect(disagreeAsk.mock.calls.map(call => call[0])).toEqual([
    QWEN,
    'claude-haiku-5-5',
  ]);

  const firstBrokenAgree = jest
    .fn()
    .mockResolvedValueOnce({ bad: true })
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'first' })
    .mockResolvedValueOnce({ same_as: 'card-1', reason: 'second' });
  await expect(
    findSame(unit, [card], firstBrokenAgree as unknown as Ask)
  ).resolves.toEqual({ result: 'same', cardId: 'card-1' });
  expect(firstBrokenAgree.mock.calls.map(call => call[0])).toEqual([
    QWEN,
    'claude-haiku-5-5',
    'claude-haiku-5-5',
  ]);
});

test('test_9_haiku_4_5_and_unknown_ids_are_ignored', () => {
  setFreeKeys();
  setClaudeKeys();
  config.freeWriters = [
    'claude-haiku-4-5',
    'unknown/model',
    QWEN,
    CF_GEMMA,
    OPENROUTER_NEMOTRON,
    OPENROUTER_GLM,
  ];
  config.freeCheckers = [
    'claude-haiku-4-5',
    'made-up',
    CF_GEMMA,
    QWEN,
  ];

  expect(isModelId('claude-haiku-4-5')).toBe(false);
  expect(writerChain()).toEqual([QWEN, CF_GEMMA, OPENROUTER_NEMOTRON, 'claude-sonnet-5-6']);
  expect(checkerChain()).toEqual([CF_GEMMA, QWEN, 'claude-haiku-5-5']);
  expect(writerChain()).not.toContain('claude-haiku-4-5');
  expect(checkerChain()).not.toContain('unknown/model');
});

test('test_10_cap_on_the_last_checker_stops_instead_of_failing_the_card', async () => {
  resetConfig();
  setClaudeKeys();
  const ask = jest.fn(async (model: string) => {
    if (model === 'claude-haiku-5-5') throw new ModelError('cap', 'cap: monthly check cap');
    return validDraft();
  });
  await expect(writeCard([simpleUnit()], ask as unknown as Ask)).rejects.toMatchObject({ kind: 'cap' });
});


test('test_f1_json_imports_have_with_type_json', () => {
  const roots = ['services', 'api', 'utils'];
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        files.push(full);
      }
    }
  };
  for (const root of roots) walk(path.resolve(process.cwd(), root));
  const missing: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text.endsWith('.json')
      ) {
        const statement = text.slice(node.getStart(source), node.getEnd());
        if (!/with\s*\{\s*type\s*:\s*['"]json['"]\s*\}/.test(statement)) {
          missing.push(file);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(missing).toEqual([]);
});
