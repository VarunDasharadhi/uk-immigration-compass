export const BACKUP_READ_CAP = 5;

const MIN_TEXT_LENGTH = 200;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_FIRECRAWL_KEYS = 3;
const FIRECRAWL_URL = 'https://api.firecrawl.dev/v2/scrape';
const APIFY_URL =
  'https://api.apify.com/v2/acts/apify~website-content-crawler/run-sync-get-dataset-items?timeout=60';

export interface BackupCounter {
  count: number;
}

export interface BackupDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  counter?: BackupCounter;
}

interface ServiceResult {
  text: string | null;
  retry: boolean;
}

const defaultCounter: BackupCounter = { count: 0 };

export function resetBackupReadCount(): void {
  defaultCounter.count = 0;
}

export const resetBackupReads = resetBackupReadCount;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAllowedUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'www.gov.uk' ||
    host === 'assets.publishing.service.gov.uk' ||
    host.endsWith('.parliament.uk')
  );
}

function keysFrom(env: Record<string, string | undefined>, name: string): string[] {
  const raw = env[name];
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
}

function shouldTryNextKey(status: number): boolean {
  return status === 401 || status === 402 || status === 429 || status >= 500;
}

function usableText(text: string): string | null {
  return text.trim().length >= MIN_TEXT_LENGTH ? text : null;
}

async function readFirecrawl(
  url: string,
  key: string,
  fetchImpl: typeof fetch
): Promise<ServiceResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(FIRECRAWL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url, formats: ['markdown'] }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return { text: null, retry: shouldTryNextKey(response.status) };
    }
    const payload: unknown = await response.json();
    const markdown =
      isRecord(payload) &&
      isRecord(payload.data) &&
      typeof payload.data.markdown === 'string'
        ? payload.data.markdown
        : '';
    return { text: usableText(markdown), retry: false };
  } catch {
    return { text: null, retry: true };
  } finally {
    clearTimeout(timer);
  }
}

async function readApify(
  url: string,
  token: string,
  fetchImpl: typeof fetch
): Promise<ServiceResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(APIFY_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        startUrls: [{ url }],
        maxCrawlPages: 1,
        crawlerType: 'cheerio',
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return { text: null, retry: shouldTryNextKey(response.status) };
    }
    const payload: unknown = await response.json();
    const first = Array.isArray(payload) ? payload[0] : null;
    const text =
      isRecord(first) && typeof first.text === 'string' ? first.text : '';
    return { text: usableText(text), retry: false };
  } catch {
    return { text: null, retry: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function readPageText(
  url: string,
  deps: BackupDeps = {}
): Promise<string | null> {
  if (!isAllowedUrl(url)) return null;

  const env = deps.env ?? process.env;
  const firecrawlKeys = keysFrom(env, 'FIRECRAWL_API_KEYS').slice(0, MAX_FIRECRAWL_KEYS);
  const apifyTokens = keysFrom(env, 'APIFY_API_TOKEN');
  if (firecrawlKeys.length === 0 && apifyTokens.length === 0) return null;

  const counter = deps.counter ?? defaultCounter;
  if (counter.count >= BACKUP_READ_CAP) return null;
  counter.count += 1;

  const fetchImpl = deps.fetch ?? fetch;

  for (const key of firecrawlKeys) {
    const result = await readFirecrawl(url, key, fetchImpl);
    if (result.text) return result.text;
    if (!result.retry) break;
  }

  for (const token of apifyTokens) {
    const result = await readApify(url, token, fetchImpl);
    if (result.text) return result.text;
    if (!result.retry) break;
  }

  return null;
}
