import Anthropic from '@anthropic-ai/sdk';
import crypto from 'crypto';
import { getCounterClient } from './cache.js';
import { redactPersonal } from './redact.js';
import { JARGON_SYSTEM_PROMPT } from './jargonPrompt.js';
import { clientKey } from './rateLimit.js';

const MAX_CHARACTERS = 8000;
const MAX_TOKENS = 8000;
const ANTHROPIC_TIMEOUT_MS = 45_000;
const COUNTER_TIMEOUT_MS = 3000;
const VISITOR_MINUTE_LIMIT = 5;
const VISITOR_DAY_LIMIT = 20;
const SITE_DAY_LIMIT = 150;
const SPEND_STOP = 1_000_000;
const PREVIEW_SPEND_STOP = 250_000;
const VISITOR_MINUTE_TTL_SECONDS = 10 * 60;
const VISITOR_DAY_TTL_SECONDS = 24 * 60 * 60;
const SITE_DAY_TTL_SECONDS = 24 * 60 * 60;
const SPEND_TTL_SECONDS = 32 * 24 * 60 * 60;

export const MESSAGES = {
  empty: 'Paste some text first.',
  tooLong: 'That is too long. Paste up to 8000 characters at a time.',
  unavailable:
    'The Jargon Buster is not available right now. The Home Office explains many of these terms on GOV.UK.',
  visitorLimit:
    'You have used the Jargon Buster a lot in a short time. Please try again later.',
  siteLimit:
    'The Jargon Buster has reached its limit for today. Please try again tomorrow.',
  spendLimit:
    'The Jargon Buster has reached its limit for this month. It opens again on the 1st.',
  tooLongToExplain:
    'That text is too long to explain in one go. Try one part of it at a time.',
  couldNotExplain: 'We could not explain that text. Try a shorter part of it.',
  notReliable: 'We could not explain that text reliably. Try a shorter part of it.',
  apiError: 'The Jargon Buster did not answer. Please try again in a minute.',
} as const;

export interface ExplainLetterOptions {
  text: unknown;
  visitor: string;
  now?: number | Date;
}

export type ExplainLetterResult =
  | { ok: true; text: string }
  | { ok: false; status: number; error: string };

function logLetter(kind: string, status: number): void {
  console.error(`[letter] ${kind} ${status}`);
}

function fail(status: number, error: string, kind: string): ExplainLetterResult {
  logLetter(kind, status);
  return { ok: false, status, error };
}

function resolveNow(now?: number | Date): Date {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  if (typeof now === 'number' && Number.isFinite(now)) return new Date(now);
  return new Date();
}

function counterCall<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('counter timeout')), COUNTER_TIMEOUT_MS);
    Promise.resolve()
      .then(run)
      .then(
        value => {
          clearTimeout(timer);
          resolve(value);
        },
        err => {
          clearTimeout(timer);
          reject(err);
        }
      );
  });
}

function makeCounterValues(raw: unknown, expectedLength: number): number[] | null {
  if (!Array.isArray(raw) || raw.length !== expectedLength) return null;
  for (const value of raw) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  }
  return raw as number[];
}

async function adjustCounter(client: any, key: string, delta: number): Promise<void> {
  try {
    const result = await counterCall(() => Promise.resolve(client.incrby(key, delta)));
    if (typeof result !== 'number' || !Number.isFinite(result)) return;
  } catch {
    // A failed refund or settle is ignored.
  }
}

function removeLetterTags(text: string): string {
  // "<£29,000" keeps its meaning; every other angle bracket becomes a space.
  return text
    .replace(/<(?=\s?[£\d])/g, ' less than ')
    .replace(/>(?=\s?[£\d])/g, ' more than ')
    .replace(/[<>]/g, ' ');
}

function visitorIdFor(visitor: string, cronSecret: string, utcDate: string): string {
  return crypto
    .createHmac('sha256', `${cronSecret}${utcDate}`)
    .update(visitor)
    .digest('hex')
    .slice(0, 32);
}

function errorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as {
    status?: unknown;
    statusCode?: unknown;
    response?: { status?: unknown };
  };
  for (const value of [candidate.status, candidate.statusCode, candidate.response?.status]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function usageCost(usage: any): number | null {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  if (typeof input !== 'number' || !Number.isFinite(input)) return null;
  if (typeof output !== 'number' || !Number.isFinite(output)) return null;
  const cacheCreation = usage.cache_creation_input_tokens;
  const cacheRead = usage.cache_read_input_tokens;
  if (
    cacheCreation !== undefined &&
    cacheCreation !== null &&
    (typeof cacheCreation !== 'number' || !Number.isFinite(cacheCreation))
  ) {
    return null;
  }
  if (
    cacheRead !== undefined &&
    cacheRead !== null &&
    (typeof cacheRead !== 'number' || !Number.isFinite(cacheRead))
  ) {
    return null;
  }
  const cost =
    input * 0.1 +
    (typeof cacheCreation === 'number' ? cacheCreation : 0) * 0.2 +
    (typeof cacheRead === 'number' ? cacheRead : 0) * 0.01 +
    output * 0.5;
  return Math.ceil(cost);
}

const NUMBER_WORDS_RE =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)\b/i;

const NUMBER_TOKEN_RE = /[0-9][0-9,.]*/g;

function normaliseNumber(raw: string): string {
  let value = raw.replace(/,/g, '');
  value = value.replace(/\.+$/g, '');
  if (value.includes('.')) {
    const parts = value.split('.');
    const whole = parts[0].replace(/^0+(?=\d)/, '');
    parts[0] = whole || '0';
    return parts.join('.');
  }
  return value.replace(/^0+(?=\d)/, '') || '0';
}

const FORBIDDEN_WORDS: { answer: RegExp; text: RegExp }[] = [
  {
    answer: /\bunfounded\b/i,
    text: /\bunfounded\b/i,
  },
  {
    answer: /\bsection\s*3\s*c\b|\bs\.?\s*3\s*c\b|\b3\s*c\s+leave\b/i,
    text: /\b(?:section|s\.?)\s*3\s*c\b|\b3\s*c\b/i,
  },
  {
    answer: /\bre[-\s]?entry\s+ban\b|\bban\s+on\s+re[-\s]?entry\b/i,
    text: /\bre[-\s]?entry(?:\s+ban)?\b/i,
  },
  {
    answer: /\bindefinite(?:ly)?\b/i,
    text: /\bindefinite(?:ly)?\b/i,
  },
  {
    // "The text does not say whether anyone meant to deceive" is a sentence the
    // prompt asks for, so only a claim that deception was used counts here.
    answer: /\bused deception\b|\bdeliberately\b|\b(?:was|were) dishonest\b/i,
    text: /\bdecept|\bdeceiv|\bdeceit|\bdishonest|\bdeliberate/i,
  },
  {
    answer: /\bbail(?:s|ed|ing)?\b/i,
    text: /\bbail(?:s|ed|ing)?\b/i,
  },
];

export function answerMatchesText(text: string, answer: string): boolean {
  if (typeof text !== 'string' || typeof answer !== 'string') return false;
  const source = redactPersonal(text);

  for (const entry of FORBIDDEN_WORDS) {
    if (entry.answer.test(answer) && !entry.text.test(source)) return false;
  }

  {
    // A text that spells numbers in words may give "28" for "twenty eight", so
    // small numbers are only checked when it has no number words.
    const smallNumbersMayBeWords = NUMBER_WORDS_RE.test(source);
    const sourceNumbers = new Set<string>();
    const sourceMatches = source.match(NUMBER_TOKEN_RE) || [];
    for (const token of sourceMatches) sourceNumbers.add(normaliseNumber(token));
    const answerMatches = answer.match(NUMBER_TOKEN_RE) || [];
    for (const token of answerMatches) {
      const value = normaliseNumber(token);
      if (smallNumbersMayBeWords && Number(value) <= 100) continue;
      if (!sourceNumbers.has(value)) return false;
    }
  }

  return true;
}

export async function explainLetter({
  text,
  visitor,
  now,
}: ExplainLetterOptions): Promise<ExplainLetterResult> {
  if (typeof text !== 'string' || !text.trim()) {
    return fail(400, MESSAGES.empty, 'bad-request');
  }
  if (text.length > MAX_CHARACTERS) {
    return fail(413, MESSAGES.tooLong, 'too-long');
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return fail(503, MESSAGES.unavailable, 'unavailable');
  }
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return fail(503, MESSAGES.unavailable, 'unavailable');
  }
  let counter: ReturnType<typeof getCounterClient> = null;
  try {
    counter = getCounterClient();
  } catch {
    counter = null;
  }
  if (!counter) {
    return fail(503, MESSAGES.unavailable, 'unavailable');
  }

  const at = resolveNow(now);
  const utcDate = at.toISOString().slice(0, 10);
  const utcMonth = at.toISOString().slice(0, 7);
  const minuteBucket = Math.floor(at.getTime() / 600_000);
  const visitorId = visitorIdFor(String(visitor ?? ''), cronSecret, utcDate);
  const base = `${counter.prefix}letter:v1:`;
  const visitorMinuteKey = `${base}visitor:${visitorId}:10m:${minuteBucket}`;
  const visitorDayKey = `${base}visitor:${visitorId}:day:${utcDate}`;
  const siteKey = `${base}site:${utcDate}`;
  const spendKey = `${base}spend:${utcMonth}`;
  const spendStop =
    counter.prefix === 'preview:' || process.env.VERCEL_ENV === 'preview'
      ? PREVIEW_SPEND_STOP
      : SPEND_STOP;

  const client: any = counter.client;
  let baseCounts: number[] | null;
  try {
    const tx = client.multi();
    tx.incr(visitorMinuteKey);
    tx.expire(visitorMinuteKey, VISITOR_MINUTE_TTL_SECONDS);
    tx.incr(visitorDayKey);
    tx.expire(visitorDayKey, VISITOR_DAY_TTL_SECONDS);
    tx.incr(siteKey);
    tx.expire(siteKey, SITE_DAY_TTL_SECONDS);
    const raw = await counterCall(() => Promise.resolve(tx.exec()));
    baseCounts = makeCounterValues(raw, 6);
  } catch {
    baseCounts = null;
  }
  if (!baseCounts) {
    return fail(503, MESSAGES.unavailable, 'counter-error');
  }

  const visitorMinuteCount = baseCounts[0];
  const visitorDayCount = baseCounts[2];
  const siteCount = baseCounts[4];

  const refundSite = async () => {
    await adjustCounter(client, siteKey, -1);
  };

  if (visitorMinuteCount > VISITOR_MINUTE_LIMIT || visitorDayCount > VISITOR_DAY_LIMIT) {
    await refundSite();
    return fail(429, MESSAGES.visitorLimit, 'visitor-limit');
  }
  if (siteCount > SITE_DAY_LIMIT) {
    await refundSite();
    return fail(429, MESSAGES.siteLimit, 'site-limit');
  }

  const redacted = removeLetterTags(redactPersonal(text));
  const userMessage = `<letter>\n${redacted}\n</letter>`;
  // A token is at least one byte, so bytes are a safe upper limit in any script.
  const reserve = Math.ceil(
    (Buffer.byteLength(JARGON_SYSTEM_PROMPT) + Buffer.byteLength(userMessage)) * 0.1 + MAX_TOKENS * 0.5
  );

  let spendCounts: number[] | null;
  try {
    const tx = client.multi();
    tx.incrby(spendKey, reserve);
    tx.expire(spendKey, SPEND_TTL_SECONDS);
    const raw = await counterCall(() => Promise.resolve(tx.exec()));
    spendCounts = makeCounterValues(raw, 2);
  } catch {
    spendCounts = null;
  }
  if (!spendCounts) {
    return fail(503, MESSAGES.unavailable, 'counter-error');
  }
  const spendTotal = spendCounts[0];

  if (spendTotal > spendStop) {
    await Promise.all([
      adjustCounter(client, siteKey, -1),
      adjustCounter(client, spendKey, -reserve),
    ]);
    return fail(429, MESSAGES.spendLimit, 'spend-limit');
  }

  let response: any;
  try {
    const anthropic = new Anthropic({
      apiKey,
      maxRetries: 0,
      timeout: ANTHROPIC_TIMEOUT_MS,
    });
    response = await anthropic.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: MAX_TOKENS,
      output_config: { effort: 'medium' },
      system: JARGON_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userMessage }],
    });
  } catch (err) {
    if (errorStatus(err) !== undefined) {
      await adjustCounter(client, spendKey, -reserve);
    }
    return fail(502, MESSAGES.apiError, 'api-error');
  }

  const actualCost = usageCost(response?.usage);
  if (actualCost !== null) {
    await adjustCounter(client, spendKey, actualCost - reserve);
  }

  if (response?.stop_reason === 'max_tokens') {
    return fail(422, MESSAGES.tooLongToExplain, 'max-tokens');
  }
  if (response?.stop_reason !== 'end_turn') {
    return fail(422, MESSAGES.couldNotExplain, 'stop-refusal');
  }

  const blocks = Array.isArray(response?.content) ? response.content : [];
  const answer = blocks
    .map((block: any) =>
      block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''
    )
    .join('');

  if (!answer.trim()) {
    return fail(422, MESSAGES.couldNotExplain, 'empty');
  }
  if (!answerMatchesText(redacted, answer)) {
    return fail(422, MESSAGES.notReliable, 'unreliable');
  }

  return { ok: true, text: answer };
}

export async function simplifyHandler(req: any, res: any): Promise<any> {
  if (res && typeof res.setHeader === 'function') {
    res.setHeader('Cache-Control', 'no-store');
  }
  try {
    if (!req || req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed.' });
    }
    const body = req.body;
    const text = body && typeof body === 'object' ? body.complexText : undefined;
    const visitorReq = req && req.headers ? req : { ...(req || {}), headers: {} };
    const visitor = clientKey(visitorReq);
    const result = await explainLetter({ text, visitor });
    if (result.ok) {
      return res.status(200).json({ simplified: result.text });
    }
    return res.status(result.status).json({ error: result.error });
  } catch {
    logLetter('unexpected', 502);
    return res.status(502).json({ error: MESSAGES.apiError });
  }
}
