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
  timeoutMs?: number;
}

const ANTHROPIC_TIMEOUT_MS = 90_000;
const CLOUDFLARE_TIMEOUT_MS = 60_000;
const OPENROUTER_TIMEOUT_MS = 150_000;
const CLOUDFLARE_MAX_TOKENS = 4000;

export interface NeuronBudget {
  reserve(neurons: number): Promise<boolean>;
  settle(reserved: number, used: number): Promise<void>;
}

const CLOUDFLARE_NEURON_RATES: Partial<
  Record<ModelId, { input: number; output: number }>
> = {
  '@cf/google/gemma-4-26b-a4b-it': { input: 9091, output: 27273 },
  '@cf/qwen/qwen3.8-27b': { input: 40909, output: 290909 },
};

let neuronBudget: NeuronBudget | null = null;

export function setCloudflareNeuronBudget(budget: NeuronBudget | null): void {
  neuronBudget = budget;
}

export const setNeuronBudget = setCloudflareNeuronBudget;
export const setCloudflareBudget = setCloudflareNeuronBudget;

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
    return Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_WORKERS_AI_TOKEN);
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
  const client = new Anthropic({ apiKey, maxRetries: 0, timeout: request.timeoutMs ?? ANTHROPIC_TIMEOUT_MS });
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

interface ChatResult {
  reply: unknown | null;
  data: unknown;
  headers: unknown;
}

async function askChat({ url, provider, apiKey, body, timeoutMs }: ChatRequest): Promise<ChatResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ModelError('temporary', 'temporary: timeout'));
    }, timeoutMs);
  });
  const run = async (): Promise<ChatResult> => {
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
    return { reply: parseChatReply(data), data, headers: response.headers };
  };
  try {
    return await Promise.race([run(), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function cloudflareWorstCaseNeurons(model: ModelId, request: AskRequest): number {
  const rates = CLOUDFLARE_NEURON_RATES[model];
  if (!rates) throw new ModelError('fatal', 'fatal: unknown Cloudflare model');
  const inputTokens = (request.system.length + request.user.length) / 3;
  const inputNeurons = (inputTokens * rates.input) / 1_000_000;
  const outputNeurons = (CLOUDFLARE_MAX_TOKENS * rates.output) / 1_000_000;
  return inputNeurons + outputNeurons;
}

function neuronCount(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloudflareUsedNeurons(headers: unknown, data: unknown): number | null {
  const fromHeader = neuronCount(getHeader(headers, 'cf-ai-neurons'));
  if (fromHeader !== null) return fromHeader;
  if (!isRecord(data)) return null;
  const result = data.result;
  for (const container of [data, result]) {
    if (!isRecord(container) || !isRecord(container.usage)) continue;
    const fromBody = neuronCount(container.usage.neurons);
    if (fromBody !== null) return fromBody;
  }
  return null;
}

async function askCloudflare(
  model: ModelId,
  request: AskRequest,
  budget: NeuronBudget | null
): Promise<unknown | null> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_WORKERS_AI_TOKEN;
  if (!accountId || !token) throw new ModelError('fatal', 'fatal: missing API key');
  const neuronBudgetForCall = budget;
  if (!neuronBudgetForCall) throw new ModelError('cap', 'cap: no neuron budget');
  const reserved = cloudflareWorstCaseNeurons(model, request);
  let allowed = false;
  try {
    allowed = await neuronBudgetForCall.reserve(reserved);
  } catch {
    throw new ModelError('cap', 'cap: neuron budget failed');
  }
  if (!allowed) throw new ModelError('cap', 'cap: neuron budget refused');
  const result = await askChat({
    url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`,
    provider: 'cloudflare',
    apiKey: token,
    timeoutMs: request.timeoutMs ?? CLOUDFLARE_TIMEOUT_MS,
    body: {
      model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      max_tokens: CLOUDFLARE_MAX_TOKENS,
      temperature: 0.2,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: 'json_object' },
    },
  });
  const used = cloudflareUsedNeurons(result.headers, result.data) ?? reserved;
  try {
    await neuronBudgetForCall.settle(reserved, used);
  } catch {
    console.error('[Models] Neuron budget settle failed');
  }
  return result.reply;
}

async function askOpenRouter(model: ModelId, request: AskRequest): Promise<unknown | null> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) throw new ModelError('fatal', 'fatal: missing API key');
  const result = await askChat({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    provider: 'openrouter',
    apiKey,
    timeoutMs: request.timeoutMs ?? OPENROUTER_TIMEOUT_MS,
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
  return result.reply;
}

export async function askModel(
  model: ModelId,
  request: AskRequest,
  budget?: NeuronBudget | null
): Promise<unknown | null> {
  const provider = providerOf(model);
  if (provider === 'anthropic') return await askAnthropic(model, request);
  if (provider === 'cloudflare') {
    const selected = budget === undefined ? neuronBudget : budget;
    return await askCloudflare(model, request, selected);
  }
  return await askOpenRouter(model, request);
}
