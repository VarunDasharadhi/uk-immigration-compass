import { fetchOfficialNews } from './govuk.js';
import { fetchDocumentText } from './govukText.js';
import { explainDocument, isFatalExplainError } from './explain.js';
import * as cache from './cache.js';
import type { Explanation } from '../types.js';

export const MAX_ITEMS_PER_RUN = 5;
export const MAX_INPUT_CHARS = 80_000;
export const MONTHLY_CALL_CAP = 40;
export const EXPLAINED_KEY = 'news:explained:v1';
export const TIME_BUDGET_MS = 100_000;
export const MAX_ATTEMPTS = 2;

export interface StoredExplanation {
  updatedAt: string;
  explanation: Explanation | null;
  attempts?: number;
}

type StoredMap = Record<string, StoredExplanation>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toStoredMap(raw: unknown): StoredMap {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!isRecord(value)) return {};
  const map: StoredMap = {};
  for (const [url, entry] of Object.entries(value)) {
    if (!isRecord(entry) || typeof entry.updatedAt !== 'string') continue;
    const explanation = entry.explanation;
    const stored: StoredExplanation = {
      updatedAt: entry.updatedAt,
      explanation: isRecord(explanation) ? (explanation as unknown as Explanation) : null,
    };
    if (typeof entry.attempts === 'number') stored.attempts = entry.attempts;
    map[url] = stored;
  }
  return map;
}

function errorDetails(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const status = isRecord(err) && typeof err.status === 'number' ? ` ${err.status}` : '';
  return `${name}${status}`;
}

function logError(url: string, err: unknown): void {
  console.error(`[ExplainNews] ${url} failed: ${errorDetails(err)}`);
}

async function persist(map: StoredMap): Promise<boolean> {
  try {
    await cache.setStrict(EXPLAINED_KEY, map);
    return true;
  } catch (err) {
    console.error(`[ExplainNews] Map write failed: ${errorDetails(err)}`);
    return false;
  }
}

function nextAttempts(storedMap: StoredMap, item: { url: string; date: string }): number {
  const entry = storedMap[item.url];
  const previous =
    entry && entry.updatedAt === item.date && typeof entry.attempts === 'number'
      ? entry.attempts
      : 0;
  return previous + 1;
}

function recordAttemptFailure(
  storedMap: StoredMap,
  item: { url: string; date: string }
): StoredMap {
  return {
    ...storedMap,
    [item.url]: {
      updatedAt: item.date,
      explanation: null,
      attempts: nextAttempts(storedMap, item),
    },
  };
}

export async function runExplanations(): Promise<{ explained: number; skipped: string | null }> {
  const startedAt = Date.now();
  if (process.env.VERCEL_ENV === 'preview') {
    return { explained: 0, skipped: 'preview' };
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return { explained: 0, skipped: 'no-key' };
  }

  const redis = cache.getRedisClient();
  if (!redis) {
    return { explained: 0, skipped: 'no-redis' };
  }

  let storedMap: StoredMap;
  try {
    storedMap = toStoredMap(await cache.getFresh(EXPLAINED_KEY));
  } catch (err) {
    console.error(`[ExplainNews] Map read failed: ${errorDetails(err)}`);
    return { explained: 0, skipped: 'storage-error' };
  }

  let official;
  try {
    official = await fetchOfficialNews();
  } catch (err) {
    console.error(`[ExplainNews] GOV.UK news failed: ${errorDetails(err)}`);
    return { explained: 0, skipped: 'govuk-error' };
  }

  const items = [
    ...official.rules.map(item => ({ url: item.url, title: item.title, date: item.date })),
    ...official.news.slice(0, 10).map(item => ({ url: item.url, title: item.title, date: item.date })),
  ];

  const pending = items
    .filter(item => {
      const entry = storedMap[item.url];
      if (!entry || entry.updatedAt !== item.date) return true;
      return typeof entry.attempts === 'number' && entry.attempts < MAX_ATTEMPTS;
    })
    .slice(0, MAX_ITEMS_PER_RUN);

  const month = new Date().toISOString().slice(0, 7);
  const counterKey = `news:explain-calls:${month}`;
  let explained = 0;

  for (const item of pending) {
    if (Date.now() - startedAt >= TIME_BUDGET_MS) {
      return { explained, skipped: 'time-budget' };
    }

    let documentText: string;
    try {
      documentText = await fetchDocumentText(item.url);
    } catch (err) {
      logError(item.url, err);
      storedMap = recordAttemptFailure(storedMap, item);
      if (!(await persist(storedMap))) return { explained, skipped: 'storage-error' };
      continue;
    }

    if (documentText.length > MAX_INPUT_CHARS) {
      storedMap = { ...storedMap, [item.url]: { updatedAt: item.date, explanation: null } };
      if (!(await persist(storedMap))) return { explained, skipped: 'storage-error' };
      continue;
    }

    let callCount: number;
    try {
      // Each document uses up to two calls: the draft and the check.
      callCount = Number(await redis.incrby(counterKey, 2));
      if (callCount === 2) {
        await redis.expire(counterKey, 40 * 24 * 60 * 60);
      }
    } catch (err) {
      logError(item.url, err);
      return { explained, skipped: 'counter-error' };
    }
    if (callCount > MONTHLY_CALL_CAP) {
      return { explained, skipped: 'monthly-cap' };
    }

    let explanation: Explanation | null;
    try {
      explanation = await explainDocument(item.title, documentText);
    } catch (err) {
      logError(item.url, err);
      if (isFatalExplainError(err)) {
        return { explained, skipped: 'api-error' };
      }
      storedMap = recordAttemptFailure(storedMap, item);
      if (!(await persist(storedMap))) return { explained, skipped: 'storage-error' };
      continue;
    }

    storedMap = {
      ...storedMap,
      [item.url]: { updatedAt: item.date, explanation },
    };
    if (explanation) explained++;
    if (!(await persist(storedMap))) return { explained, skipped: 'storage-error' };
  }

  return { explained, skipped: null };
}
