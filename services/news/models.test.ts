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
const ANTHROPIC_KEY = 'anthropic-secret-key';
const schema = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
};

async function captureError(run: () => Promise<unknown>): Promise<ModelError> {
  try {
    await run();
  } catch (error) {
    return error as ModelError;
  }
  throw new Error('Expected the model request to fail');
}

function expectSafe(error: ModelError, kind: ModelError['kind'], status?: number, text?: string) {
  expect(error).toBeInstanceOf(ModelError);
  expect(error.kind).toBe(kind);
  if (status !== undefined) expect(error.message).toContain(String(status));
  if (text !== undefined) expect(error.message).toContain(text);
  expect(`${error.message} ${error.stack ?? ''}`).not.toContain(ANTHROPIC_KEY);
}

afterEach(() => {
  jest.useRealTimers();
  mockAnthropic.mockReset();
  mockCreate.mockReset();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
});

test('both_models_use_anthropic_with_block_selection_and_no_temperature', async () => {
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
  const models: ModelId[] = ['claude-sonnet-5-6', 'claude-haiku-5-5'];
  expect(providerOf('claude-sonnet-5-6')).toBe('anthropic');
  expect(providerOf('claude-haiku-5-5')).toBe('anthropic');
  expect(hasKey('claude-sonnet-5-6')).toBe(true);
  expect(hasKey('claude-haiku-5-5')).toBe(true);

  mockAnthropic.mockImplementation((config: any) => ({
    config,
    messages: { create: mockCreate },
  }));
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy as unknown as typeof fetch;

  for (const model of models) {
    mockCreate.mockResolvedValueOnce({
      stop_reason: 'end_turn',
      content: [
        { type: 'thinking', thinking: 'ignored' },
        { type: 'text', text: '{"ok":true}' },
      ],
    });
    await expect(
      askModel(model, { system: 'system text', user: 'user text', schema, effort: 'low' })
    ).resolves.toEqual({ ok: true });
    const request = mockCreate.mock.calls[mockCreate.mock.calls.length - 1][0];
    expect(request).toEqual({
      model,
      max_tokens: 8000,
      system: 'system text',
      messages: [{ role: 'user', content: 'user text' }],
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema },
      },
    });
    expect(request).not.toHaveProperty('temperature');
  }
  expect(mockAnthropic).toHaveBeenCalledWith({
    apiKey: ANTHROPIC_KEY,
    maxRetries: 0,
    timeout: 90_000,
  });
  expect(fetchSpy).not.toHaveBeenCalled();
});

test('refusal_max_tokens_bad_json_and_missing_key_give_null_or_fatal', async () => {
  mockAnthropic.mockImplementation(() => ({ messages: { create: mockCreate } }));

  delete process.env.ANTHROPIC_API_KEY;
  expect(hasKey('claude-haiku-5-5')).toBe(false);
  const missing = await captureError(() =>
    askModel('claude-haiku-5-5', { system: 's', user: 'u', schema, effort: 'low' })
  );
  expectSafe(missing, 'fatal');
  expect(missing.message).toContain('missing API key');

  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
  for (const stop_reason of ['refusal', 'max_tokens']) {
    mockCreate.mockResolvedValueOnce({
      stop_reason,
      content: [{ type: 'text', text: '{"ok":true}' }],
    });
    await expect(
      askModel('claude-haiku-5-5', { system: 's', user: 'u', schema, effort: 'low' })
    ).resolves.toBeNull();
  }
  mockCreate.mockResolvedValueOnce({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'not json' }],
  });
  await expect(
    askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
  ).resolves.toBeNull();
});

test('error_mapping_includes_rate_limit_fatal_temporary_and_cap_kind', async () => {
  process.env.ANTHROPIC_API_KEY = ANTHROPIC_KEY;
  mockAnthropic.mockImplementation(() => ({ messages: { create: mockCreate } }));

  mockCreate.mockRejectedValueOnce({
    status: 429,
    headers: new Headers({ 'retry-after': '3' }),
    message: `rate limited ${ANTHROPIC_KEY}`,
  });
  const limited = await captureError(() =>
    askModel('claude-haiku-5-5', { system: 's', user: 'u', schema, effort: 'low' })
  );
  expectSafe(limited, 'rate-limit', 429);
  expect(limited.retryAfterMs).toBe(3000);

  mockCreate.mockRejectedValueOnce({ status: 403, message: ANTHROPIC_KEY });
  expectSafe(
    await captureError(() =>
      askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'fatal',
    403
  );

  mockCreate.mockRejectedValueOnce({ status: 500, message: ANTHROPIC_KEY });
  expectSafe(
    await captureError(() =>
      askModel('claude-sonnet-5-6', { system: 's', user: 'u', schema, effort: 'low' })
    ),
    'temporary',
    500
  );

  mockCreate.mockRejectedValueOnce({
    name: 'APIConnectionTimeoutError',
    message: `timed out ${ANTHROPIC_KEY}`,
  });
  const timedOut = await captureError(() =>
    askModel('claude-haiku-5-5', { system: 's', user: 'u', schema, effort: 'low' })
  );
  expectSafe(timedOut, 'temporary', undefined, 'timeout');

  const cap = new ModelError('cap', 'cap: over monthly limit');
  expect(cap.kind).toBe('cap');
});
