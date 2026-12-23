import Anthropic from '@anthropic-ai/sdk';

export type ModelId = 'claude-sonnet-5-6' | 'claude-haiku-5-5';

export class ModelError extends Error {
  kind: 'rate-limit' | 'fatal' | 'temporary' | 'cap';
  retryAfterMs?: number;

  constructor(
    kind: 'rate-limit' | 'fatal' | 'temporary' | 'cap',
    message: string,
    retryAfterMs?: number
  ) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface AskRequest {
  system: string;
  user: string;
  schema: object;
  effort: 'low' | 'medium';
}

const ANTHROPIC_TIMEOUT_MS = 90_000;

export function providerOf(_model: ModelId): 'anthropic' {
  return 'anthropic';
}

export function hasKey(_model: ModelId): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

function retryAfterMsFrom(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) return Math.max(0, timestamp - Date.now());
  return undefined;
}

function getHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const candidate = headers as {
    get?: (key: string) => unknown;
    [key: string]: unknown;
  };
  if (typeof candidate.get === 'function') {
    const value = candidate.get(name) ?? candidate.get(name.toLowerCase());
    return typeof value === 'string' ? value : undefined;
  }
  const key = Object.keys(candidate).find(entry => entry.toLowerCase() === name.toLowerCase());
  if (!key) return undefined;
  const value = candidate[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function errorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  for (const value of [candidate.status, candidate.statusCode, candidate.response?.status]) {
    if (typeof value === 'number') return value;
  }
  return undefined;
}

function errorHeaders(err: unknown): unknown {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as { headers?: unknown; response?: { headers?: unknown } };
  return candidate.headers ?? candidate.response?.headers;
}

function mapAnthropicError(err: unknown): ModelError {
  if (err instanceof ModelError) return err;
  const status = errorStatus(err);
  if (status !== undefined) {
    if (status === 429) {
      const retryAfterMs = retryAfterMsFrom(getHeader(errorHeaders(err), 'retry-after'));
      return new ModelError('rate-limit', `rate-limit: ${status}`, retryAfterMs);
    }
    if (status === 401 || status === 403) return new ModelError('fatal', `fatal: ${status}`);
    if (status >= 500) return new ModelError('temporary', `temporary: ${status}`);
    return new ModelError('fatal', `fatal: ${status}`);
  }
  const name = typeof (err as { name?: unknown }).name === 'string'
    ? ((err as { name: string }).name)
    : '';
  const label = /timeout|abort/i.test(name) ? 'timeout' : 'network';
  return new ModelError('temporary', `temporary: ${label}`);
}

async function askAnthropic(model: ModelId, request: AskRequest): Promise<unknown | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new ModelError('fatal', 'fatal: missing API key');
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: ANTHROPIC_TIMEOUT_MS });
  let response: { stop_reason?: string; content?: unknown } | null;
  try {
    response = (await client.messages.create({
      model,
      max_tokens: 8000,
      system: request.system,
      messages: [{ role: 'user', content: request.user }],
      output_config: {
        effort: request.effort,
        format: {
          type: 'json_schema',
          schema: request.schema as { [key: string]: unknown },
        },
      },
    })) as unknown as { stop_reason?: string; content?: unknown };
  } catch (err) {
    throw mapAnthropicError(err);
  }

  if (!response || response.stop_reason !== 'end_turn') return null;
  const blocks = Array.isArray(response.content) ? response.content : [];
  const text = blocks
    .map(block => {
      if (!block || typeof block !== 'object') return '';
      const candidate = block as { type?: unknown; text?: unknown };
      return candidate.type === 'text' && typeof candidate.text === 'string' ? candidate.text : '';
    })
    .join('');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function askModel(
  model: ModelId,
  request: AskRequest
): Promise<unknown | null> {
  return await askAnthropic(model, request);
}
