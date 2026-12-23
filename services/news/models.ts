import Anthropic from '@anthropic-ai/sdk';

export type ModelId =
  | 'claude-sonnet-5-6'
  | 'claude-haiku-5-5'
  | '@cf/qwen/qwen3.8-27b'
  | '@cf/google/gemma-4-26b-a4b-it'
  | 'nvidia/nemotron-3-ultra-550b-a55b:free'
  | 'z-ai/glm-5.3:free'
  | 'google/gemma-4-26b-a4b-it:free';

export type ModelProvider = 'anthropic' | 'cloudflare' | 'openrouter';

export const CLAUDE_MODELS: readonly ModelId[] = [
  'claude-sonnet-5-6',
  'claude-haiku-5-5',
];

export const CLOUDFLARE_MODELS: readonly ModelId[] = [
  '@cf/qwen/qwen3.8-27b',
  '@cf/google/gemma-4-26b-a4b-it',
];

export const OPENROUTER_MODELS: readonly ModelId[] = [
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'z-ai/glm-5.3:free',
  'google/gemma-4-26b-a4b-it:free',
];

export const FREE_MODELS: readonly ModelId[] = [
  ...CLOUDFLARE_MODELS,
  ...OPENROUTER_MODELS,
];

export const ALL_MODELS: readonly ModelId[] = [...CLAUDE_MODELS, ...FREE_MODELS];

const PROVIDERS: Record<ModelId, ModelProvider> = {
  'claude-sonnet-5-6': 'anthropic',
  'claude-haiku-5-5': 'anthropic',
  '@cf/qwen/qwen3.8-27b': 'cloudflare',
  '@cf/google/gemma-4-26b-a4b-it': 'cloudflare',
  'nvidia/nemotron-3-ultra-550b-a55b:free': 'openrouter',
  'z-ai/glm-5.3:free': 'openrouter',
  'google/gemma-4-26b-a4b-it:free': 'openrouter',
};

let askDirMode = false;

export function setAskDirMode(enabled: boolean): void {
  askDirMode = enabled;
}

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
const CLOUDFLARE_TIMEOUT_MS = 60_000;
const OPENROUTER_TIMEOUT_MS = 150_000;

export function isModelId(value: unknown): value is ModelId {
  return typeof value === 'string' && (ALL_MODELS as readonly string[]).includes(value);
}

export function providerOf(model: ModelId): ModelProvider {
  const provider = PROVIDERS[model];
  if (!provider) throw new ModelError('fatal', 'fatal: unknown model');
  return provider;
}

export function hasKey(model: ModelId): boolean {
  if (!isModelId(model)) return false;
  if (askDirMode && CLAUDE_MODELS.includes(model)) return true;
  const provider = providerOf(model);
  if (provider === 'anthropic') return Boolean(process.env.ANTHROPIC_API_KEY);
  if (provider === 'cloudflare') {
    return Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_AI_TOKEN);
  }
  return Boolean(process.env.OPENROUTER_API_KEY);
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

function stripCodeFence(text: string): string {
  let trimmed = text.trim();
  const fenced = /^```[a-zA-Z0-9_-]*\s*([\s\S]*?)\s*```$/.exec(trimmed);
  if (fenced) return fenced[1].trim();
  if (!trimmed.startsWith('```')) return trimmed;
  trimmed = trimmed.replace(/^```[^\n]*\n?/, '');
  return trimmed.replace(/\n?```\s*$/, '').trim();
}

function parseChatReply(data: unknown): unknown | null {
  if (!data || typeof data !== 'object') return null;
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const choice = choices[0];
  if (!choice || typeof choice !== 'object') return null;
  const candidate = choice as {
    finish_reason?: unknown;
    message?: { content?: unknown };
  };
  if (candidate.finish_reason !== 'stop') return null;
  const content = candidate.message?.content;
  if (typeof content !== 'string') return null;
  const text = stripCodeFence(content);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function mapFreeStatus(
  status: number,
  provider: ModelProvider,
  headers: unknown
): ModelError {
  if (status === 429 || (provider === 'openrouter' && status === 402)) {
    const retryAfterMs = retryAfterMsFrom(getHeader(headers, 'retry-after'));
    return new ModelError('rate-limit', `rate-limit: ${status}`, retryAfterMs);
  }
  if (status === 401 || status === 403 || status === 400) {
    return new ModelError('fatal', `fatal: ${status}`);
  }
  if (status >= 500) return new ModelError('temporary', `temporary: ${status}`);
  return new ModelError('fatal', `fatal: ${status}`);
}

function networkError(err: unknown, timedOut: boolean): ModelError {
  if (err instanceof ModelError) return err;
  const name = typeof (err as { name?: unknown })?.name === 'string'
    ? ((err as { name: string }).name)
    : '';
  const message = typeof (err as { message?: unknown })?.message === 'string'
    ? ((err as { message: string }).message)
    : '';
  if (timedOut || /timeout|abort/i.test(name) || /timeout|abort/i.test(message)) {
    return new ModelError('temporary', 'temporary: timeout');
  }
  return new ModelError('temporary', 'temporary: network');
}

interface ChatRequest {
  url: string;
  provider: ModelProvider;
  apiKey: string;
  body: Record<string, unknown>;
  timeoutMs: number;
}

async function askChat({ url, provider, apiKey, body, timeoutMs }: ChatRequest): Promise<unknown | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ModelError('temporary', 'temporary: timeout'));
    }, timeoutMs);
  });
  const run = async (): Promise<unknown | null> => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      throw networkError(err, false);
    }
    const hasStatus = typeof response.status === 'number';
    const status = hasStatus
      ? response.status
      : response.ok === false
        ? 500
        : 200;
    const ok = hasStatus
      ? status >= 200 && status < 300
      : response.ok !== false;
    if (!ok) throw mapFreeStatus(status, provider, response.headers);
    let data: unknown;
    try {
      data = await response.json();
    } catch (err) {
      throw networkError(err, false);
    }
    return parseChatReply(data);
  };
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function askCloudflare(model: ModelId, request: AskRequest): Promise<unknown | null> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_AI_TOKEN;
  if (!accountId || !token) throw new ModelError('fatal', 'fatal: missing API key');
  return askChat({
    url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`,
    provider: 'cloudflare',
    apiKey: token,
    timeoutMs: CLOUDFLARE_TIMEOUT_MS,
    body: {
      model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      max_tokens: 6000,
      temperature: 0.2,
      reasoning_effort: request.effort,
      response_format: { type: 'json_object' },
    },
  });
}

async function askOpenRouter(model: ModelId, request: AskRequest): Promise<unknown | null> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new ModelError('fatal', 'fatal: missing API key');
  return askChat({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    provider: 'openrouter',
    apiKey,
    timeoutMs: OPENROUTER_TIMEOUT_MS,
    body: {
      model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      max_tokens: 12000,
      reasoning_effort: request.effort,
      response_format: { type: 'json_object' },
    },
  });
}

export async function askModel(
  model: ModelId,
  request: AskRequest
): Promise<unknown | null> {
  const provider = providerOf(model);
  if (provider === 'anthropic') return await askAnthropic(model, request);
  if (provider === 'cloudflare') return await askCloudflare(model, request);
  return await askOpenRouter(model, request);
}
