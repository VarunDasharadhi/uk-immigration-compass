import Anthropic from '@anthropic-ai/sdk';

export type ModelId = 'openai/gpt-oss-120b' | 'openai/gpt-oss-20b' | 'claude-sonnet-5-6';

export class ModelError extends Error {
  kind: 'rate-limit' | 'fatal' | 'temporary';
  retryAfterMs?: number;

  constructor(kind: 'rate-limit' | 'fatal' | 'temporary', message: string, retryAfterMs?: number) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

interface AskRequest {
  system: string;
  user: string;
  schema: object;
  effort: 'low' | 'medium';
}

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_TIMEOUT_MS = 60_000;
const ANTHROPIC_TIMEOUT_MS = 90_000;

export function providerOf(model: ModelId): 'groq' | 'anthropic' {
  return model === 'claude-sonnet-5-6' ? 'anthropic' : 'groq';
}

export function hasKey(model: ModelId): boolean {
  return providerOf(model) === 'anthropic'
    ? Boolean(process.env.ANTHROPIC_API_KEY)
    : Boolean(process.env.GROQ_API_KEY);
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

async function readBodyText(response: Response): Promise<string> {
  if (typeof response.text === 'function') return await response.text();
  if (typeof response.json === 'function') {
    const payload: unknown = await response.json();
    return typeof payload === 'string' ? payload : JSON.stringify(payload);
  }
  return '';
}

function groqErrorCode(body: string): string | undefined {
  try {
    const payload = JSON.parse(body) as { error?: { code?: unknown } };
    return payload && payload.error && typeof payload.error.code === 'string'
      ? payload.error.code
      : undefined;
  } catch {
    return undefined;
  }
}

function parseGroqReply(text: string): unknown | null {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const choice = choices[0] as {
    finish_reason?: unknown;
    message?: { content?: unknown };
  };
  if (!choice || typeof choice !== 'object') return null;
  if (choice.finish_reason !== undefined && choice.finish_reason !== 'stop') return null;
  const content = choice.message && choice.message.content;
  if (typeof content !== 'string' || content.trim() === '') return null;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

async function runGroqRequest(
  model: ModelId,
  request: AskRequest,
  apiKey: string,
  controller: AbortController
): Promise<unknown | null> {
  const responseFormat =
    model === 'openai/gpt-oss-120b'
      ? {
          type: 'json_schema',
          json_schema: {
            name: 'response',
            strict: true,
            schema: request.schema,
          },
        }
      : { type: 'json_object' };

  let response: Response;
  try {
    response = await fetch(GROQ_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: request.system },
          { role: 'user', content: request.user },
        ],
        max_tokens: 4500,
        temperature: 0.2,
        reasoning_effort: request.effort,
        response_format: responseFormat,
      }),
      signal: controller.signal,
    });
  } catch {
    throw new ModelError(
      'temporary',
      controller.signal.aborted ? 'temporary: timeout' : 'temporary: network'
    );
  }

  let text: string;
  try {
    text = await readBodyText(response);
  } catch {
    throw new ModelError(
      'temporary',
      controller.signal.aborted ? 'temporary: timeout' : 'temporary: network'
    );
  }

  const ok =
    typeof response.ok === 'boolean'
      ? response.ok
      : response.status >= 200 && response.status < 300;
  if (!ok) {
    const status = response.status;
    if (status === 429) {
      const retryAfterMs = retryAfterMsFrom(getHeader(response.headers, 'retry-after'));
      throw new ModelError('rate-limit', `rate-limit: ${status}`, retryAfterMs);
    }
    if (status === 401 || status === 403) {
      throw new ModelError('fatal', `fatal: ${status}`);
    }
    if (status === 400) {
      if (groqErrorCode(text) === 'json_validate_failed') return null;
      throw new ModelError('fatal', `fatal: ${status}`);
    }
    if (status >= 500) {
      throw new ModelError('temporary', `temporary: ${status}`);
    }
    throw new ModelError('fatal', `fatal: ${status}`);
  }

  return parseGroqReply(text);
}

async function askGroq(model: ModelId, request: AskRequest): Promise<unknown | null> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new ModelError('fatal', 'fatal: missing API key');
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ModelError('temporary', 'temporary: timeout'));
    }, GROQ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([runGroqRequest(model, request, apiKey, controller), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
      max_tokens: 6000,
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
  if (providerOf(model) === 'anthropic') return await askAnthropic(model, request);
  return await askGroq(model, request);
}
