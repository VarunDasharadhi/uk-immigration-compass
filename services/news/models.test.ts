/**
 * @jest-environment node
 * @jest-environment-options {"window": {}}
 */
const mockCreate = jest.fn();
const mockAnthropic = jest.fn();

jest.mock('@anthropic-ai/sdk', () => {
  const ctor: any = jest.fn((...args: any[]) => mockAnthropic(...args));
  return { __esModule: true, default: ctor };
});

import { askModel, hasKey, ModelError, providerOf } from './models.js';
import type { ModelId } from './models.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const GROQ_KEY = 'groq-secret-key';
const ANTHROPIC_KEY = 'anthropic-secret-key';
const schema = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};

function response(status: number, payload: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  };
}

function groqOk(content: string, finishReason = 'stop') {
  return response(200, {
    choices: [{ finish_reason: finishReason, message: { content } }],
  });
}

async function captureError(run: () => Promise<unknown>): Promise<ModelError> {
  try {
    await run();
  } catch (error) {
    return error as ModelError;
  }
  throw new Error('Expected the model request to fail');
}

function expectSafe(
  error: ModelError,
  kind: ModelError['kind'],
  status?: number,
  text?: string
) {
  expect(error).toBeInstanceOf(ModelError);
  expect(error.kind).toBe(kind);
  if (status !== undefined) expect(error.message).toContain(String(status));
  if (text !== undefined) expect(error.message).toContain(text);
  const allText = `${error.message} ${error.stack ?? ''}`;
  expect(allText).not.toContain(GROQ_KEY);
  expect(allText).not.toContain(ANTHROPIC_KEY);
}

afterEach(() => {
  jest.useRealTimers();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
});

test('test_7_ask_model_requests_and_error_mapping', async () => {
  process.env.GROQ_API_KEY = GROQ_KEY;
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;

  expect(providerOf('openai/gpt-oss-120b')).toBe('groq');
  expect(providerOf('openai/gpt-oss-20b')).toBe('groq');
  expect(providerOf('claude-sonnet-5-6')).toBe('anthropic');
  expect(hasKey('openai/gpt-oss-120b')).toBe(true);
  expect(hasKey('claude-sonnet-5-6')).toBe(true);

  const fetchMock = jest.fn();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockAnthropic.mockReset().mockImplementation((config: any) => ({
    config,
    messages: { create: mockCreate },
  }));
  mockCreate.mockReset();

  fetchMock.mockResolvedValueOnce(groqOk('{"ok":true}'));
  await expect(
    askModel('openai/gpt-oss-120b', {
      system: 'system text',
      user: 'user text',
      schema,
      effort: 'medium',
    })
  ).resolves.toEqual({ ok: true });
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
  expect(init.method).toBe('POST');
  expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${GROQ_KEY}`);
  const body120 = JSON.parse(String(init.body));
  expect(body120).toMatchObject({
    model: 'openai/gpt-oss-120b',
    messages: [
      { role: 'system', content: 'system text' },
      { role: 'user', content: 'user text' },
    ],
    max_tokens: 4500,
    temperature: 0.2,
    reasoning_effort: 'medium',
    response_format: {
      type: 'json_schema',
      json_schema: { strict: true, schema },
    },
  });

  fetchMock.mockResolvedValueOnce(groqOk('{"ok":false}'));
  await expect(
    askModel('openai/gpt-oss-20b', {
      system: 'system text',
      user: 'user text',
      schema,
      effort: 'low',
    })
  ).resolves.toEqual({ ok: false });
  const body20 = JSON.parse(String((fetchMock.mock.calls[1][1] as RequestInit).body));
  expect(body20.model).toBe('openai/gpt-oss-20b');
  expect(body20.reasoning_effort).toBe('low');
  expect(body20.response_format).toEqual({ type: 'json_object' });

  mockCreate.mockResolvedValueOnce({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: '{"ok":true}' }],
  });
  await expect(
    askModel('claude-sonnet-5-6', {
      system: 'system text',
      user: 'user text',
      schema,
      effort: 'low',
    })
  ).resolves.toEqual({ ok: true });
  expect(mockAnthropic).toHaveBeenCalledWith({
    apiKey: ANTHROPIC_KEY,
    maxRetries: 0,
    timeout: 90_000,
  });
  expect(mockCreate).toHaveBeenCalledWith({
    model: 'claude-sonnet-5-6',
    max_tokens: 6000,
    system: 'system text',
    messages: [{ role: 'user', content: 'user text' }],
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema },
    },
  });

  fetchMock.mockResolvedValueOnce(
    response(429, { error: { message: `rate limited ${GROQ_KEY}` } }, { 'retry-after': '2' })
  );
  const groq429 = await captureError(() =>
    askModel('openai/gpt-oss-120b', { system: 's', user: 'u', schema, effort: 'low' })
  );
  expectSafe(groq429, 'rate-limit', 429);
  expect(groq429.retryAfterMs).toBe(2000);

  mockCreate.mockRejectedValueOnce({
    status: 429,
    headers: new Headers({ 'retry-after': '3' }),
    message: `rate limited ${ANTHROPIC_KEY}`,
  });
  const anthropic429 = await captureError(() =>
    askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
  );
  expectSafe(anthropic429, 'rate-limit', 429);
  expect(anthropic429.retryAfterMs).toBe(3000);

  fetchMock.mockResolvedValueOnce(response(401, { error: { message: GROQ_KEY } }));
  expectSafe(
    await captureError(() =>
      askModel('openai/gpt-oss-120b', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'fatal',
    401
  );

  mockCreate.mockRejectedValueOnce({ status: 403, message: ANTHROPIC_KEY });
  expectSafe(
    await captureError(() =>
      askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'fatal',
    403
  );

  fetchMock.mockResolvedValueOnce(response(500, { error: { message: GROQ_KEY } }));
  expectSafe(
    await captureError(() =>
      askModel('openai/gpt-oss-20b', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'temporary',
    500
  );

  mockCreate.mockRejectedValueOnce({ status: 500, message: ANTHROPIC_KEY });
  expectSafe(
    await captureError(() =>
      askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'temporary',
    500
  );

  fetchMock.mockResolvedValueOnce(
    response(400, {
      error: { code: 'json_validate_failed', message: `bad json ${GROQ_KEY}` },
    })
  );
  await expect(
    askModel('openai/gpt-oss-120b', { system: 's', user: 'u', schema, effort: 'low' })
  ).resolves.toBeNull();

  fetchMock.mockResolvedValueOnce(
    response(400, { error: { message: `credit balance too low ${GROQ_KEY}` } })
  );
  expectSafe(
    await captureError(() =>
      askModel('openai/gpt-oss-120b', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'fatal',
    400
  );

  mockCreate.mockRejectedValueOnce({
    status: 400,
    message: `credit balance too low ${ANTHROPIC_KEY}`,
  });
  expectSafe(
    await captureError(() =>
      askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'fatal',
    400
  );

  fetchMock.mockResolvedValueOnce(groqOk('{"ok":true}', 'length'));
  await expect(
    askModel('openai/gpt-oss-20b', { system: 's', user: 'u', schema, effort: 'low' })
  ).resolves.toBeNull();

  fetchMock.mockResolvedValueOnce(groqOk('not json'));
  await expect(
    askModel('openai/gpt-oss-20b', { system: 's', user: 'u', schema, effort: 'low' })
  ).resolves.toBeNull();

  mockCreate.mockResolvedValueOnce({
    stop_reason: 'max_tokens',
    content: [{ type: 'text', text: '{"ok":true}' }],
  });
  await expect(
    askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
  ).resolves.toBeNull();

  mockCreate.mockResolvedValueOnce({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'not json' }],
  });
  await expect(
    askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
  ).resolves.toBeNull();

  fetchMock.mockRejectedValueOnce(new Error(`network down ${GROQ_KEY}`));
  expectSafe(
    await captureError(() =>
      askModel('openai/gpt-oss-120b', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'temporary',
    undefined,
    'network'
  );

  mockCreate.mockRejectedValueOnce({
    name: 'APIConnectionTimeoutError',
    message: `timed out ${ANTHROPIC_KEY}`,
  });
  const anthropicTimeout = await captureError(() =>
    askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
  );
  expectSafe(anthropicTimeout, 'temporary', undefined, 'timeout');

  jest.useFakeTimers();
  fetchMock.mockImplementationOnce(() => new Promise(() => undefined));
  const groqPending = captureError(() =>
    askModel('openai/gpt-oss-20b', { system: 's', user: 'u', schema, effort: 'low' })
  );
  await jest.advanceTimersByTimeAsync(60_000);
  const groqTimeout = await groqPending;
  expectSafe(groqTimeout, 'temporary', undefined, 'timeout');
  jest.useRealTimers();

  const model: ModelId = 'openai/gpt-oss-20b';
  expect(providerOf(model)).toBe('groq');
});
