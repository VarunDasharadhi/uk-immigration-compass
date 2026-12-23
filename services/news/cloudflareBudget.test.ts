/** @jest-environment node */
jest.mock('../../data/news-models.json', () => ({
  __esModule: true,
  default: { freeWriters: [] as string[], freeCheckers: [] as string[], claudeWriter: true },
}));

jest.mock('../cache.js', () => ({
  getFresh: jest.fn(),
  setStrict: jest.fn(),
  getRedisClient: jest.fn(),
}));

jest.mock('./sources.js', () => {
  const actual = jest.requireActual('./sources.js');
  return { ...actual, listDocuments: jest.fn(), fetchUnits: jest.fn() };
});

import modelsConfig from '../../data/news-models.json';
import * as cache from '../cache.js';
import {
  askModel,
  cloudflareWorstCaseNeurons,
  ModelError,
  setCloudflareNeuronBudget,
} from './models.js';
import type { AskRequest, NeuronBudget } from './models.js';
import { OMIT_PROMPT } from './prompts.js';
import { createRedisNeuronBudget, runNews } from './run.js';
import { fetchUnits, listDocuments } from './sources.js';
import type { ChangeUnit, OfficialDoc, StoredCard } from './types.js';

const QWEN = '@cf/qwen/qwen3.8-27b';
const GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const GLM = 'z-ai/glm-5.3:free';
const SOURCE_TEXT = 'The fee changes for all applicants from 1 May 2027.';

const config = modelsConfig as unknown as {
  freeWriters: string[];
  freeCheckers: string[];
  claudeWriter: boolean;
};

const originalEnv = { ...process.env };
const originalFetch = global.fetch;
const getFreshMock = cache.getFresh as jest.Mock;
const setStrictMock = cache.setStrict as jest.Mock;
const getRedisClientMock = cache.getRedisClient as jest.Mock;
const listDocumentsMock = listDocuments as jest.Mock;
const fetchUnitsMock = fetchUnits as jest.Mock;

const schema = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};

function request(overrides: Partial<AskRequest> = {}): AskRequest {
  return {
    system: 'system text',
    user: 'user text',
    schema,
    effort: 'medium',
    ...overrides,
  };
}

function jsonResponse(
  data: unknown,
  headers: Record<string, string> = {},
  status = 200
): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    json: async () => data,
  } as unknown as Response;
}

function draftReply() {
  return {
    headline: {
      text: 'The fee changes for applicants.',
      quote: 'The fee changes for all applicants from 1 May 2027.',
    },
    what_changes: [
      {
        text: 'The fee changes for all applicants.',
        quote: 'The fee changes for all applicants from 1 May 2027.',
      },
    ],
    who_is_affected: [],
    dates: [],
    category: 'General',
  };
}

function checkerReply(user: string): unknown {
  const ids = [...user.matchAll(/^(l\d+):/gm)].map(match => match[1]);
  return {
    lines: ids.map(id => ({
      id,
      group: 'all applicants',
      conditions: 'none',
      status: 'starts later',
      verdict: 'ok',
    })),
  };
}

function makeDoc(): OfficialDoc {
  return {
    url: 'https://www.gov.uk/government/news/example',
    title: 'Example change',
    description: 'Official description.',
    kind: 'news',
    published: '2026-12-20',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };
}

function makeUnit(doc: OfficialDoc): ChangeUnit {
  return {
    key: `${doc.url}#example-change`,
    docUrl: doc.url,
    url: doc.url,
    docTitle: doc.title,
    kind: doc.kind,
    published: doc.published,
    updatedAt: doc.updatedAt,
    heading: doc.title,
    description: doc.description,
    text: SOURCE_TEXT,
    startText: '',
    ruleDates: [],
  };
}

function setKeys(): void {
  process.env.CLOUDFLARE_ACCOUNT_ID = 'test-account';
  process.env.CLOUDFLARE_WORKERS_AI_TOKEN = 'test-token';
  process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.VERCEL_ENV;
}

function makeRedis(start = 0) {
  const values = new Map<string, number>();
  const redis = {
    set: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 1),
    incrby: jest.fn(async (key: string, amount: number) => {
      const next = (values.get(key) ?? start) + amount;
      values.set(key, next);
      return next;
    }),
    expire: jest.fn(async () => 1),
  };
  return { redis, values };
}

function setupRun(redis: ReturnType<typeof makeRedis>['redis']): void {
  getFreshMock.mockReset().mockImplementation(async (key: string) => {
    if (key === 'news:cards:v1') return { cards: [], checkedAt: '' };
    if (key === 'news:state:v1') return { units: {}, docs: {} };
    return undefined;
  });
  setStrictMock.mockReset().mockResolvedValue(undefined);
  getRedisClientMock.mockReset().mockReturnValue(redis);
  const doc = makeDoc();
  const unit = makeUnit(doc);
  listDocumentsMock.mockReset().mockResolvedValue([doc]);
  fetchUnitsMock.mockReset().mockResolvedValue([unit]);
}

afterEach(() => {
  setCloudflareNeuronBudget(null);
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
  config.freeWriters = [];
  config.freeCheckers = [];
  config.claudeWriter = true;
  jest.restoreAllMocks();
});

test('test_1_no_budget_or_refused_reserve_makes_no_call', async () => {
  setKeys();
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy as unknown as typeof fetch;

  await expect(askModel(QWEN, request())).rejects.toMatchObject({ kind: 'cap' });
  expect(fetchSpy).not.toHaveBeenCalled();

  setCloudflareNeuronBudget({
    reserve: async () => false,
    settle: async () => undefined,
  });
  await expect(askModel(QWEN, request())).rejects.toMatchObject({ kind: 'cap' });
  expect(fetchSpy).not.toHaveBeenCalled();

  setCloudflareNeuronBudget({
    reserve: async () => {
      throw new Error('budget unavailable');
    },
    settle: async () => undefined,
  });
  await expect(askModel(QWEN, request())).rejects.toMatchObject({ kind: 'cap' });
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('test_2_over_limit_makes_no_call_uses_next_model_and_run_continues', async () => {
  setKeys();
  config.freeWriters = [QWEN, GEMMA];
  config.freeCheckers = [GLM];
  const { redis, values } = makeRedis();
  const today = new Date().toISOString().slice(0, 10);
  values.set(`news:cf-neurons:${today}`, 5600);
  setupRun(redis);
  const fetchSpy = jest.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (String(url).includes('openrouter')) {
      const user = body.messages[1].content as string;
      return jsonResponse({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(checkerReply(user)) } }],
      });
    }
    if (body.messages[0].content === OMIT_PROMPT) {
      return jsonResponse(
        {
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ missing: [] }) },
            },
          ],
          usage: { neurons: 50 },
        },
        { 'cf-ai-neurons': '50' }
      );
    }
    return jsonResponse(
      {
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(draftReply()) } }],
        usage: { neurons: 50 },
      },
      { 'cf-ai-neurons': '50' }
    );
  });
  global.fetch = fetchSpy as unknown as typeof fetch;

  const result = await runNews();
  expect(result.skipped).toBeNull();
  expect(result.written).toBe(1);
  const cloudflareModels = fetchSpy.mock.calls
    .filter(call => String(call[0]).includes('api.cloudflare.com'))
    .map(call => JSON.parse(String(call[1].body)).model);
  expect(cloudflareModels).toEqual([GEMMA, GEMMA]);
  const saved = setStrictMock.mock.calls.filter(call => call[0] === 'news:cards:v1');
  const cards = saved[saved.length - 1][1].cards as StoredCard[];
  expect(cards).toHaveLength(1);
  expect(cards[0].writer).toBe(GEMMA);
});

test('test_3_counter_error_makes_no_call', async () => {
  setKeys();
  config.freeWriters = [QWEN];
  config.freeCheckers = [GLM];
  const today = new Date().toISOString().slice(0, 10);
  const redis = {
    set: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 1),
    incrby: jest.fn(async (key: string, _amount: number) => {
      if (key === `news:cf-neurons:${today}`) throw new Error('counter down');
      return 1;
    }),
    expire: jest.fn(async () => 1),
  };
  setupRun(redis);
  const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy as unknown as typeof fetch;

  const result = await runNews();
  expect(result.skipped).toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
  errorSpy.mockRestore();
});

test('test_4_settle_uses_reported_neurons_or_keeps_reserved', async () => {
  setKeys();
  const req = request({ system: 'system text here', user: 'user text here' });
  const reserved = cloudflareWorstCaseNeurons(QWEN, req);

  const budget: NeuronBudget = {
    reserve: jest.fn().mockResolvedValue(true),
    settle: jest.fn().mockResolvedValue(undefined),
  };
  setCloudflareNeuronBudget(budget);

  const cases: { data: unknown; headers?: Record<string, string>; used: number }[] = [
    {
      data: { choices: [], usage: { neurons: 999 } },
      headers: { 'cf-ai-neurons': '17' },
      used: 17,
    },
    { data: { choices: [], usage: { neurons: 23 } }, used: 23 },
    { data: { choices: [], result: { usage: { neurons: 29 } } }, used: 29 },
    { data: { choices: [] }, used: reserved },
  ];

  for (const entry of cases) {
    (budget.settle as jest.Mock).mockClear();
    global.fetch = jest.fn().mockResolvedValue(jsonResponse(entry.data, entry.headers));
    await askModel(QWEN, req);
    expect(budget.reserve).toHaveBeenCalledWith(reserved);
    expect(budget.settle).toHaveBeenCalledWith(reserved, entry.used);
  }

  (budget.settle as jest.Mock).mockClear();
  global.fetch = jest.fn().mockResolvedValue(jsonResponse({}, {}, 500));
  await expect(askModel(QWEN, req)).rejects.toBeInstanceOf(ModelError);
  expect(budget.settle).not.toHaveBeenCalled();
});

test('test_5_request_has_thinking_off_and_reasoning_content_never_appears_in_a_card', async () => {
  setKeys();
  config.freeWriters = [QWEN];
  config.freeCheckers = [GLM];
  const { redis } = makeRedis();
  setupRun(redis);
  const budget: NeuronBudget = {
    reserve: jest.fn().mockResolvedValue(true),
    settle: jest.fn().mockResolvedValue(undefined),
  };
  setCloudflareNeuronBudget(budget);
  const fetchSpy = jest.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (String(url).includes('openrouter')) {
      const user = body.messages[1].content as string;
      return jsonResponse({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify(checkerReply(user)),
              reasoning_content: 'SECRET_REASONING',
            },
          },
        ],
      });
    }
    if (body.messages[0].content === OMIT_PROMPT) {
      return jsonResponse({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({ missing: [] }),
              reasoning_content: 'SECRET_REASONING',
            },
          },
        ],
      });
    }
    return jsonResponse({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify(draftReply()),
            reasoning_content: 'SECRET_REASONING',
          },
        },
      ],
    });
  });
  global.fetch = fetchSpy as unknown as typeof fetch;

  const result = await runNews();
  expect(result.skipped).toBeNull();
  expect(result.written).toBe(1);

  const cloudflareCall = fetchSpy.mock.calls.find(call =>
    String(call[0]).includes('api.cloudflare.com')
  );
  expect(cloudflareCall).toBeDefined();
  const body = JSON.parse(String(cloudflareCall![1].body));
  expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  expect(body.max_tokens).toBe(4000);
  expect(body).not.toHaveProperty('reasoning_effort');

  const saved = setStrictMock.mock.calls.filter(call => call[0] === 'news:cards:v1');
  const cards = saved[saved.length - 1][1].cards as StoredCard[];
  expect(cards).toHaveLength(1);
  expect(JSON.stringify(cards)).not.toContain('SECRET_REASONING');
  expect(JSON.stringify(cards)).not.toContain('reasoning_content');
});

test('test_6_redis_budget_undoes_reserve_over_limit_and_expires_in_three_days', async () => {
  const values = new Map<string, number>();
  const redis = {
    incrby: jest.fn(async (key: string, amount: number) => {
      const next = (values.get(key) ?? 0) + amount;
      values.set(key, next);
      return next;
    }),
    expire: jest.fn(async () => 1),
  };
  const budget = createRedisNeuronBudget(redis, 'news:cf-neurons:2026-12-23', 6000);

  await expect(budget.reserve(4000)).resolves.toBe(true);
  expect(redis.expire).toHaveBeenCalledWith('news:cf-neurons:2026-12-23', 3 * 24 * 60 * 60);
  await expect(budget.reserve(3000)).resolves.toBe(false);
  expect(values.get('news:cf-neurons:2026-12-23')).toBe(4000);
  await budget.settle(4000, 120);
  expect(values.get('news:cf-neurons:2026-12-23')).toBe(120);
});
