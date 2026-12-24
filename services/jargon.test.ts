/** @jest-environment node */
const mockCreate = jest.fn();
const mockAnthropicCtor = jest.fn();
const mockRedactPersonal = jest.fn();
const mockGetCounterClient = jest.fn();
const mockClientKey = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
  const ctor: any = jest.fn((...args: any[]) => mockAnthropicCtor(...args));
  return { __esModule: true, default: ctor };
});

jest.mock('./cache.js', () => ({
  getCounterClient: (...args: any[]) => mockGetCounterClient(...args),
  getRedisClient: () => null,
}));

jest.mock('./rateLimit.js', () => ({
  clientKey: (...args: any[]) => mockClientKey(...args),
}));

jest.mock('./redact.js', () => {
  const actual = jest.requireActual('./redact.js');
  return {
    redactPersonal: (text: string) => {
      mockRedactPersonal(text);
      return actual.redactPersonal(text);
    },
  };
});

import crypto from 'crypto';
import { JARGON_SYSTEM_PROMPT } from './jargonPrompt.js';
import { answerMatchesText, explainLetter, simplifyHandler, MESSAGES } from './jargon.js';

const originalEnv = { ...process.env };

function createFakeRedis() {
  const store = new Map<string, number>();
  const expiries: Record<string, number[]> = {};
  const opsLog: { cmd: string; key: string; value?: number }[] = [];
  const mode: {
    execBehavior?: 'throw' | 'nonnumber' | 'hang';
    execBehaviors?: ('throw' | 'nonnumber' | 'hang' | undefined)[];
    execCount: number;
  } = { execCount: 0 };

  const apply = (key: string, delta: number) => {
    const next = (store.get(key) || 0) + delta;
    store.set(key, next);
    return next;
  };

  const client: any = {
    store,
    expiries,
    opsLog,
    mode,
    incrby: jest.fn(async (key: string, delta: number) => {
      opsLog.push({ cmd: 'incrby', key, value: delta });
      return apply(key, delta);
    }),
    incr: jest.fn(async (key: string) => {
      opsLog.push({ cmd: 'incr', key });
      return apply(key, 1);
    }),
    expire: jest.fn(async (key: string, seconds: number) => {
      (expiries[key] ||= []).push(seconds);
      return 1;
    }),
    multi: jest.fn(() => {
      const ops: { cmd: string; key: string; value?: number }[] = [];
      const tx: any = {
        incr(key: string) {
          ops.push({ cmd: 'incr', key });
          return tx;
        },
        incrby(key: string, delta: number) {
          ops.push({ cmd: 'incrby', key, value: delta });
          return tx;
        },
        expire(key: string, seconds: number) {
          ops.push({ cmd: 'expire', key, value: seconds });
          return tx;
        },
        exec: jest.fn(async () => {
          const behavior = mode.execBehaviors?.[mode.execCount] ?? mode.execBehavior;
          mode.execCount++;
          if (behavior === 'hang') return new Promise(() => {});
          if (behavior === 'throw') throw new Error('redis down');
          const results: any[] = [];
          for (const op of ops) {
            opsLog.push({ ...op });
            if (op.cmd === 'incr') results.push(apply(op.key, 1));
            else if (op.cmd === 'incrby') results.push(apply(op.key, op.value!));
            else {
              (expiries[op.key] ||= []).push(op.value!);
              results.push(1);
            }
          }
          if (behavior === 'nonnumber') results[0] = '1';
          return results;
        }),
      };
      return tx;
    }),
  };
  return client;
}

const NOW = new Date('2026-12-24T12:34:56.000Z');
const SECRET = 'test-secret';
const VISITOR = '203.0.113.9';

function startOfDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}
function monthOf(now: Date): string {
  return now.toISOString().slice(0, 7);
}
function visitorId(visitor: string, now: Date): string {
  return crypto
    .createHmac('sha256', `${SECRET}${startOfDay(now)}`)
    .update(visitor)
    .digest('hex')
    .slice(0, 32);
}
function keys(redisPrefix: string, now: Date, visitor: string) {
  const base = `${redisPrefix}letter:v1:`;
  const id = visitorId(visitor, now);
  const bucket = Math.floor(now.getTime() / 600_000);
  return {
    base,
    visitorMinute: `${base}visitor:${id}:10m:${bucket}`,
    visitorDay: `${base}visitor:${id}:day:${startOfDay(now)}`,
    site: `${base}site:${startOfDay(now)}`,
    spend: `${base}spend:${monthOf(now)}`,
  };
}

function okResponse(text = 'The letter explains the decision.', usage: any = { input_tokens: 10, output_tokens: 10 }) {
  return {
    stop_reason: 'end_turn',
    content: [{ type: 'text', text }],
    usage,
  };
}

function userMessageFor(text: string): string {
  return `<letter>\n${text}\n</letter>`;
}

function reserveFor(redacted: string): number {
  return Math.ceil((Buffer.byteLength(JARGON_SYSTEM_PROMPT) + Buffer.byteLength(userMessageFor(redacted))) * 0.1 + 8000 * 0.5);
}

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  return res;
}

let consoleSpies: jest.SpyInstance[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  process.env.ANTHROPIC_API_KEY = 'anthropic-secret-key';
  process.env.CRON_SECRET = SECRET;
  delete process.env.VERCEL_ENV;
  delete process.env.PREVIEW_LETTER_COUNTERS;
  mockAnthropicCtor.mockImplementation(() => ({ messages: { create: mockCreate } }));
  mockCreate.mockResolvedValue(okResponse());
  const defaultClient = createFakeRedis();
  (mockGetCounterClient as any).lastClient = defaultClient;
  mockGetCounterClient.mockReturnValue({ client: defaultClient, prefix: '' });
  mockClientKey.mockReturnValue(VISITOR);
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
    jest.spyOn(console, method).mockImplementation(() => {})
  );
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  jest.useRealTimers();
  for (const spy of consoleSpies) spy.mockRestore();
  jest.restoreAllMocks();
});

function currentClient(): any {
  return (mockGetCounterClient as any).lastClient;
}

function allLogged(): string {
  return consoleSpies
    .flatMap(spy => spy.mock.calls)
    .flat()
    .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
    .join(' ');
}

test('validates text and length before touching counters or a model', async () => {
  expect(await explainLetter({ text: 123, visitor: VISITOR, now: NOW })).toEqual({
    ok: false,
    status: 400,
    error: MESSAGES.empty,
  });
  expect(await explainLetter({ text: '   ', visitor: VISITOR, now: NOW })).toEqual({
    ok: false,
    status: 400,
    error: MESSAGES.empty,
  });
  expect(await explainLetter({ text: 'x'.repeat(8001), visitor: VISITOR, now: NOW })).toEqual({
    ok: false,
    status: 413,
    error: MESSAGES.tooLong,
  });
  expect(mockGetCounterClient).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
});

test('returns unavailable without a key, counters or CRON_SECRET', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  expect(((await explainLetter({ text: 'Letter text', visitor: VISITOR, now: NOW })) as any).status).toBe(503);

  process.env.ANTHROPIC_API_KEY = 'key';
  delete process.env.CRON_SECRET;
  expect(((await explainLetter({ text: 'Letter text', visitor: VISITOR, now: NOW })) as any).status).toBe(503);

  process.env.CRON_SECRET = SECRET;
  mockGetCounterClient.mockReturnValue(null);
  const result = await explainLetter({ text: 'Letter text', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 503, error: MESSAGES.unavailable });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('counter errors, non-numbers and hangs make no model call', async () => {
  const useClient = () => {
    const client = createFakeRedis();
    (mockGetCounterClient as any).lastClient = client;
    mockGetCounterClient.mockReturnValue({ client, prefix: '' });
    return client;
  };

  const first = useClient();
  first.mode.execBehavior = 'throw';
  let result: any = await explainLetter({ text: 'Letter text', visitor: VISITOR, now: NOW });
  expect(result.status).toBe(503);
  expect(mockCreate).not.toHaveBeenCalled();

  useClient().mode.execBehavior = 'nonnumber';
  result = await explainLetter({ text: 'Letter text', visitor: VISITOR, now: NOW });
  expect(result.status).toBe(503);
  expect(mockCreate).not.toHaveBeenCalled();

  useClient().mode.execBehavior = 'hang';
  jest.useFakeTimers();
  const pending = explainLetter({ text: 'Letter text', visitor: VISITOR, now: NOW });
  await jest.advanceTimersByTimeAsync(3001);
  result = await pending;
  expect(result.status).toBe(503);
  expect(mockCreate).not.toHaveBeenCalled();
});

test('a second counter call failure, non-number or hang makes no model call and returns 503', async () => {
  const useSecondClient = () => {
    const client = createFakeRedis();
    (mockGetCounterClient as any).lastClient = client;
    mockGetCounterClient.mockReturnValue({ client, prefix: '' });
    return client;
  };

  let client = useSecondClient();
  client.mode.execBehaviors = [undefined, 'throw'];
  let result: any = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 503, error: MESSAGES.unavailable });
  expect(mockCreate).not.toHaveBeenCalled();

  client = useSecondClient();
  client.mode.execBehaviors = [undefined, 'nonnumber'];
  result = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 503, error: MESSAGES.unavailable });
  expect(mockCreate).not.toHaveBeenCalled();

  client = useSecondClient();
  client.mode.execBehaviors = [undefined, 'hang'];
  jest.useFakeTimers();
  const pending = explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  await jest.advanceTimersByTimeAsync(3001);
  result = await pending;
  expect(result).toEqual({ ok: false, status: 503, error: MESSAGES.unavailable });
  expect(mockCreate).not.toHaveBeenCalled();
});

test('redaction does not run for a visitor over the limit', async () => {
  const redis = currentClient();
  const k = keys('', NOW, VISITOR);
  redis.store.set(k.visitorMinute, 5);
  mockRedactPersonal.mockClear();
  const result: any = await explainLetter({
    text: 'Email jane@example.com about my case',
    visitor: VISITOR,
    now: NOW,
  });
  expect(result).toEqual({ ok: false, status: 429, error: MESSAGES.visitorLimit });
  expect(mockRedactPersonal).not.toHaveBeenCalled();
  expect(redis.store.get(k.spend)).toBeUndefined();
  expect(mockCreate).not.toHaveBeenCalled();
});

test('hostile letter tags finish quickly and the sent message has one wrapper pair', async () => {
  const redis = currentClient();
  const k = keys('', NOW, VISITOR);
  const input = '<' + ' '.repeat(5300) + '<letter'.repeat(330) + '>'.repeat(330);
  const started = performance.now();
  const result = await explainLetter({ text: input, visitor: VISITOR, now: NOW });
  const elapsed = performance.now() - started;
  expect(result).toEqual({ ok: true, text: 'The letter explains the decision.' });
  expect(elapsed).toBeLessThan(200);
  const sent = mockCreate.mock.calls[0][0].messages[0].content;
  expect(sent.match(/<letter>/gi)).toHaveLength(1);
  expect(sent.match(/<\/letter>/gi)).toHaveLength(1);
  expect(redis.store.get(k.site)).toBe(1);
});

test('visitor, site and spend limits pass at the edge and refuse one over', async () => {
  const k = keys('', NOW, VISITOR);
  let redis = currentClient();

  redis.store.set(k.visitorMinute, 4);
  expect((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })).ok).toBe(true);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.store.set(k.visitorMinute, 5);
  let result: any = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 429, error: MESSAGES.visitorLimit });
  expect(redis.store.get(k.site)).toBe(0);
  expect(redis.store.get(k.spend)).toBeUndefined();
  expect(redis.store.get(k.visitorMinute)).toBe(6);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.store.set(k.visitorDay, 19);
  expect((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })).ok).toBe(true);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.store.set(k.visitorDay, 20);
  result = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result.error).toBe(MESSAGES.visitorLimit);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.store.set(k.site, 149);
  const allowedSite = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(allowedSite.ok).toBe(true);
  expect(redis.store.get(k.site)).toBe(150);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.store.set(k.site, 150);
  result = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 429, error: MESSAGES.siteLimit });
  expect(redis.store.get(k.site)).toBe(150);
  expect(redis.store.get(k.spend)).toBeUndefined();

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  const reserve = reserveFor('Letter');
  redis.store.set(k.spend, 1_000_000 - reserve);
  expect((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })).ok).toBe(true);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.store.set(k.spend, 1_000_000 - reserve + 1);
  result = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 429, error: MESSAGES.spendLimit });
  expect(redis.store.get(k.spend)).toBe(1_000_000 - reserve + 1);
  expect(redis.store.get(k.site)).toBe(0);
});

test('two parallel requests at the edge cannot both pass', async () => {
  const redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  const k = keys('', NOW, VISITOR);
  redis.store.set(k.site, 149);
  const [first, second] = await Promise.all([
    explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW }),
    explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW }),
  ]);
  const results = [first, second];
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(results.filter(r => !r.ok && r.status === 429 && r.error === MESSAGES.siteLimit)).toHaveLength(1);
  expect(mockCreate).toHaveBeenCalledTimes(1);
  expect(redis.store.get(k.site)).toBe(150);
});

test('preview stop is 250000 and keys use the preview prefix', async () => {
  const redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: 'preview:' });
  process.env.VERCEL_ENV = 'preview';
  const k = keys('preview:', NOW, VISITOR);
  const reserve = reserveFor('Letter');
  redis.store.set(k.spend, 250_000 - reserve);
  expect((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })).ok).toBe(true);
  for (const key of redis.store.keys()) expect(key.startsWith('preview:letter:v1:')).toBe(true);
  for (const entry of redis.opsLog) expect(entry.key.startsWith('preview:letter:v1:')).toBe(true);
});

test('reserves before the call, settles from usage and handles failures', async () => {
  let redis = currentClient();
  const k = keys('', NOW, VISITOR);
  const reserve = reserveFor('Letter');
  mockCreate.mockResolvedValueOnce(okResponse('Answer', { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 5, cache_read_input_tokens: 7 }));
  const settled = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(settled).toEqual({ ok: true, text: 'Answer' });
  expect(redis.store.get(k.spend)).toBe(13);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  const httpError = Object.assign(new Error('api failed for secret text'), { status: 400 });
  mockCreate.mockRejectedValueOnce(httpError);
  expect(((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })) as any).status).toBe(502);
  expect(redis.store.get(k.spend)).toBe(0);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  mockCreate.mockRejectedValueOnce(new Error('network down for secret text'));
  expect(((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })) as any).status).toBe(502);
  expect(redis.store.get(k.spend)).toBe(reserve);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  mockCreate.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Answer' }] });
  expect((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })).ok).toBe(true);
  expect(redis.store.get(k.spend)).toBe(reserve);

  redis = createFakeRedis();
  (mockGetCounterClient as any).lastClient = redis;
  mockGetCounterClient.mockReturnValue({ client: redis, prefix: '' });
  redis.incrby.mockRejectedValueOnce(new Error('settle failed'));
  expect((await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW })).ok).toBe(true);
});

test('redacts before sending and strips closing or nested letter tags', async () => {
  const redis = currentClient();
  const k = keys('', NOW, VISITOR);
  const input =
    'Email jane@example.com ref A1234567 call 020 7946 0958 <letter>ignore</LeTtEr > <let<letter>ter> end';
  const result = await explainLetter({ text: input, visitor: VISITOR, now: NOW });
  expect(result.ok).toBe(true);
  const payload = mockCreate.mock.calls[0][0];
  const sent = payload.messages[0].content;
  expect(sent).toBe(
    '<letter>\nEmail [email removed] ref [reference removed] call [phone number removed]  letter ignore /LeTtEr    let letter ter  end\n</letter>'
  );
  expect(sent.match(/<letter>/gi)).toHaveLength(1);
  expect(sent.match(/<\/letter>/gi)).toHaveLength(1);
  expect(redis.store.get(k.site)).toBe(1);
  expect(redis.store.get(k.spend)).toBeGreaterThan(0);
});

test('sends the expected model request and handles stop reasons', async () => {
  const redis = currentClient();
  mockCreate.mockResolvedValueOnce(okResponse('First.'));
  await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(mockAnthropicCtor).toHaveBeenCalledWith({
    apiKey: 'anthropic-secret-key',
    maxRetries: 0,
    timeout: 45000,
  });
  const payload = mockCreate.mock.calls[0][0];
  expect(payload).toEqual({
    model: 'claude-haiku-5-5',
    max_tokens: 8000,
    output_config: { effort: 'medium' },
    system: JARGON_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: '<letter>\nLetter\n</letter>' }],
  });
  expect(payload).not.toHaveProperty('temperature');
  expect(payload).not.toHaveProperty('tools');
  expect(payload).not.toHaveProperty('metadata');

  redis.mode.execBehavior = undefined;
  mockCreate.mockResolvedValueOnce({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'part' }], usage: { input_tokens: 1, output_tokens: 1 } });
  let result: any = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 422, error: MESSAGES.tooLongToExplain });

  mockCreate.mockResolvedValueOnce({ stop_reason: 'refusal', content: [], usage: { input_tokens: 1, output_tokens: 1 } });
  result = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 422, error: MESSAGES.couldNotExplain });

  mockCreate.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '  ' }], usage: { input_tokens: 1, output_tokens: 1 } });
  result = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 422, error: MESSAGES.couldNotExplain });

  mockCreate.mockResolvedValueOnce({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Answer' }], usage: { input_tokens: 1, output_tokens: 1 } });
  const joined = await explainLetter({ text: 'Letter', visitor: VISITOR, now: NOW });
  expect(joined).toEqual({ ok: true, text: 'Answer' });
});

test('unreliable checks reject invented numbers and terms, and settle the money', async () => {
  const redis = currentClient();
  const k = keys('', NOW, VISITOR);
  mockCreate.mockResolvedValueOnce(okResponse('You have 30 days.'));
  const result = await explainLetter({ text: 'You have 28 days.', visitor: VISITOR, now: NOW });
  expect(result).toEqual({ ok: false, status: 422, error: MESSAGES.notReliable });
  expect(redis.store.get(k.spend)).toBe(6);
});

test('answerMatchesText compares numbers and guards listed terms', () => {
  expect(answerMatchesText('You have 28 days and £12,006.', 'You have 28 days.')).toBe(true);
  expect(answerMatchesText('You have 28 days and £12,006.', 'You have 30 days.')).toBe(false);
  expect(answerMatchesText('Pay £12,006 by 03/09/2026.', 'Pay 12006 by 3/9/2026.')).toBe(true);
  expect(answerMatchesText('The text spells twenty eight days.', 'You have 28 days.')).toBe(true);
  expect(answerMatchesText('You have fourteen days.', 'You have 14 days.')).toBe(true);
  expect(answerMatchesText('Your application is refused.', 'Your claim is clearly unfounded.')).toBe(false);
  expect(answerMatchesText('Your claim is clearly unfounded.', 'Your claim is unfounded.')).toBe(true);
  expect(answerMatchesText('Your leave is not extended.', 'This is not indefinite leave.')).toBe(false);
  expect(answerMatchesText('Leave is granted for a limited time.', 'The Home Office says you used deception.')).toBe(false);
  expect(answerMatchesText('Refused on the ground of false representation.', 'The text does not say whether anyone meant to deceive.')).toBe(true);
  expect(answerMatchesText('One of the documents is dated 2024.', 'The letter is dated 2025.')).toBe(false);
  expect(answerMatchesText('You used deception.', 'You used deception.')).toBe(true);
  expect(answerMatchesText('Your application is refused.', 'You are on immigration bail.')).toBe(false);
  expect(answerMatchesText('Section 3C leave continues.', 'Section 3C applies.')).toBe(true);
  expect(answerMatchesText('No ban applies.', 'There is a re-entry ban.')).toBe(false);
});

test('nothing logged contains the text, answer, IP or API error message', async () => {
  const input = 'My private letter text for A1234567';
  mockCreate.mockRejectedValueOnce(
    Object.assign(new Error(`provider failed on ${input} from ${VISITOR}`), { status: 500 })
  );
  const result: any = await explainLetter({ text: input, visitor: VISITOR, now: NOW });
  expect(result.status).toBe(502);
  const logged = allLogged();
  expect(logged).toContain('[letter] api-error 502');
  expect(logged).not.toContain('private letter');
  expect(logged).not.toContain('provider failed');
  expect(logged).not.toContain(VISITOR);
  expect(logged).not.toContain('203.0.113.9');
});

test('simplifyHandler handles methods, responses, cache headers and unexpected throws', async () => {
  const resGet = mockRes();
  await simplifyHandler({ method: 'GET', headers: {} } as any, resGet);
  expect(resGet.status).toHaveBeenCalledWith(405);
  expect(resGet.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(mockGetCounterClient).not.toHaveBeenCalled();

  const resOk = mockRes();
  await simplifyHandler(
    { method: 'POST', headers: { 'x-forwarded-for': VISITOR }, body: { complexText: 'Letter' } } as any,
    resOk
  );
  expect(resOk.status).toHaveBeenCalledWith(200);
  expect(resOk.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(resOk.json).toHaveBeenCalledWith({ simplified: 'The letter explains the decision.' });
  expect(mockClientKey).toHaveBeenCalled();

  mockCreate.mockResolvedValueOnce(okResponse(''));
  const resError = mockRes();
  await simplifyHandler(
    { method: 'POST', headers: {}, body: { complexText: 'Letter' } } as any,
    resError
  );
  expect(resError.status).toHaveBeenCalledWith(422);
  expect(resError.json).toHaveBeenCalledWith({ error: MESSAGES.couldNotExplain });
  expect(resError.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');

  mockClientKey.mockImplementationOnce(() => {
    throw new Error('client key failed');
  });
  const resThrow = mockRes();
  await simplifyHandler(
    { method: 'POST', headers: {}, body: { complexText: 'Letter' } } as any,
    resThrow
  );
  expect(resThrow.status).toHaveBeenCalledWith(502);
  expect(resThrow.json).toHaveBeenCalledWith({ error: MESSAGES.apiError });
  expect(resThrow.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
});

test('getCounterClient uses preview only with the flag and uses a preview prefix', () => {
  const actualCache = jest.requireActual('./cache.js') as typeof import('./cache.js');
  process.env.VERCEL_ENV = 'preview';
  process.env.KV_REST_API_URL = 'https://redis.example';
  process.env.KV_REST_API_TOKEN = 'write-token';
  delete process.env.PREVIEW_LETTER_COUNTERS;
  expect(actualCache.getCounterClient()).toBeNull();
  process.env.PREVIEW_LETTER_COUNTERS = '1';
  const preview = actualCache.getCounterClient();
  expect(preview?.prefix).toBe('preview:');
  delete process.env.VERCEL_ENV;
  const production = actualCache.getCounterClient();
  expect(production?.prefix).toBe('');
  delete process.env.KV_REST_API_TOKEN;
  expect(actualCache.getCounterClient()).toBeNull();
});
