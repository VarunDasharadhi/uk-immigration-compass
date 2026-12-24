/**
 * cache.ts
 * In-memory cache for feed data with two persistence backends:
 * - Local / Render: disk file at .cache/feeds.json
 * - Vercel: Upstash Redis (shared across all function instances)
 *   Env vars set automatically by the Vercel Upstash marketplace integration:
 *   UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN
 */

import fs from 'fs';
import path from 'path';
import { Redis } from '@upstash/redis';

// Vercel's filesystem is read-only except /tmp; use that in serverless environments
const CACHE_DIR = process.env.VERCEL
  ? '/tmp/.cache'
  : path.resolve(process.cwd(), '.cache');
const CACHE_FILE = path.join(CACHE_DIR, 'feeds.json');

const isPreview = process.env.VERCEL_ENV === 'preview';

// True when KV env vars are present (set by Vercel Upstash marketplace integration)
const isRedis = Boolean(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
const redis = isPreview
  ? process.env.KV_REST_API_URL && process.env.KV_REST_API_READ_ONLY_TOKEN
    ? new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_READ_ONLY_TOKEN })
    : null
  : isRedis
    ? new Redis({ url: process.env.KV_REST_API_URL!, token: process.env.KV_REST_API_TOKEN! })
    : null;

// Shared with services/rateLimit.ts so rate limiting reuses this same Redis
// connection instead of opening a second one.
export function getRedisClient(): Redis | null {
  return isPreview ? null : redis;
}

// Dedicated client for the Jargon Buster counters. Preview can use writable
// counters only when explicitly switched on, and writes under its own prefix.
export function getCounterClient(): { client: Redis; prefix: string } | null {
  const url = process.env.KV_REST_API_URL;
  if (!url) return null;
  const preview = process.env.VERCEL_ENV === 'preview';
  if (preview) {
    if (process.env.PREVIEW_LETTER_COUNTERS !== '1') return null;
    const token = process.env.KV_REST_API_TOKEN;
    if (!token) return null;
    return {
      // `retry: false` still sends twice in this client; zero retries is what is meant.
      client: new Redis({ url, token, retry: { retries: 0 } }),
      prefix: 'preview:',
    };
  }
  const token = process.env.KV_REST_API_TOKEN;
  if (!token) return null;
  return {
    // `retry: false` still sends twice in this client; zero retries is what is meant.
      client: new Redis({ url, token, retry: { retries: 0 } }),
    prefix: '',
  };
}

// Raw clients for the sponsor store (values are gzip+base64 strings and must
// never be auto-deserialised). One lazy client per read/write mode.
const SPONSOR_CLIENTS: Partial<Record<'read' | 'write', { client: Redis; prefix: string }>> = {};

export function getSponsorStoreClient(
  mode: 'read' | 'write'
): { client: Redis; prefix: string } | null {
  const url = process.env.KV_REST_API_URL;
  const preview = process.env.VERCEL_ENV === 'preview';

  let token: string | undefined;
  let prefix = '';
  if (preview) {
    if (mode === 'read') {
      token = process.env.KV_REST_API_READ_ONLY_TOKEN;
    } else if (process.env.FILL_PREVIEW_STORE === '1') {
      token = process.env.KV_REST_API_TOKEN;
    }
    prefix = 'preview:';
  } else {
    token = process.env.KV_REST_API_TOKEN;
  }

  if (!url || !token) return null;
  const existing = SPONSOR_CLIENTS[mode];
  if (existing) return existing;

  const created = {
    client: new Redis({
      url,
      token,
      automaticDeserialization: false,
      responseEncoding: false,
    }),
    prefix,
  };
  SPONSOR_CLIENTS[mode] = created;
  return created;
}

function serialisedSize(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

// Upstash rejects a request over 10 MB, so keep each pipeline at most 4 MB of
// serialised values and run the batches one after another.
const SET_MANY_BATCH_BYTES = 4 * 1024 * 1024;
function splitSetManyEntries(
  entries: [string, string][]
): [string, string][][] {
  const batches: [string, string][][] = [];
  let current: [string, string][] = [];
  let currentBytes = 0;
  for (const entry of entries) {
    const bytes = serialisedSize(entry[1]);
    if (current.length > 0 && currentBytes + bytes > SET_MANY_BATCH_BYTES) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

interface CacheEntry {
  data: any;
  savedAt: number;
}

const store = new Map<string, CacheEntry>();

export function load(): void {
  if (isRedis || (isPreview && redis)) return; // Redis handles persistence on Vercel; no disk to read
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const parsed: Record<string, CacheEntry> = JSON.parse(raw);
    for (const [key, entry] of Object.entries(parsed)) {
      store.set(key, entry);
    }
    console.log(`[Cache] Loaded ${store.size} entries from disk`);
  } catch {
    // File absent or corrupt — start empty
    console.log('[Cache] No disk cache found, starting fresh');
  }
}

function writeStore(): void {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
  const obj: Record<string, CacheEntry> = {};
  for (const [key, entry] of store.entries()) {
    obj[key] = entry;
  }
  fs.writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

function persist(): void {
  try {
    writeStore();
  } catch (err) {
    console.error('[Cache] Failed to persist to disk:', err);
  }
}

export async function get(key: string): Promise<any | undefined> {
  const entry = store.get(key);
  if (entry) return entry.data;

  if (redis) {
    try {
      const raw = await redis.get<string>(key);
      if (raw) {
        const parsed: CacheEntry = typeof raw === 'string' ? JSON.parse(raw) : raw as CacheEntry;
        store.set(key, parsed);
        console.log(`[Cache] Redis hit: ${key}`);
        return parsed.data;
      }
    } catch (err) {
      console.error('[Cache] Redis get failed:', err);
    }
  }
  return undefined;
}

export async function getFresh(key: string): Promise<any | undefined> {
  if (!redis) return store.get(key)?.data;
  try {
    const raw = await redis.get<string>(key);
    if (!raw) return undefined;
    const parsed: CacheEntry = typeof raw === 'string' ? JSON.parse(raw) : raw as CacheEntry;
    store.set(key, parsed);
    return parsed.data;
  } catch (err) {
    console.error('[Cache] Redis getFresh failed:', err);
    throw err;
  }
}

export function has(key: string): boolean {
  return store.has(key);
}

export async function set(key: string, data: any): Promise<void> {
  const entry: CacheEntry = { data, savedAt: Date.now() };
  store.set(key, entry);
  if (isPreview) return;
  if (redis) {
    try {
      await redis.set(key, JSON.stringify(entry));
    } catch (err) {
      console.error('[Cache] Redis set failed:', err);
    }
  } else {
    persist();
  }
}

export async function setStrict(key: string, data: any): Promise<void> {
  const entry: CacheEntry = { data, savedAt: Date.now() };
  store.set(key, entry);
  if (isPreview) return;
  if (redis) {
    await redis.set(key, JSON.stringify(entry));
  } else {
    writeStore();
  }
}

// Bulk variant for writing many keys at once (e.g. priming hundreds of small
// cache entries in a loop). set() persists to disk on every call — rewriting
// the whole accumulated file each time is fine for a few calls a day, but
// O(n^2) for hundreds of calls in a tight loop. This persists/pipelines once
// for the whole batch instead.
export async function setMany(entries: Record<string, any>): Promise<void> {
  const now = Date.now();
  for (const [key, data] of Object.entries(entries)) {
    store.set(key, { data, savedAt: now });
  }
  if (isPreview) return;
  if (redis) {
    try {
      const serialised: [string, string][] = Object.entries(entries).map(([key, data]) => [
        key,
        JSON.stringify({ data, savedAt: now }),
      ]);
      const batches = splitSetManyEntries(serialised);
      for (const batch of batches) {
        const pipeline = redis.pipeline();
        for (const [key, value] of batch) {
          pipeline.set(key, value);
        }
        await pipeline.exec();
      }
    } catch (err) {
      console.error('[Cache] Redis setMany failed:', err);
    }
  } else {
    persist();
  }
}

export function ageMs(key: string): number {
  const entry = store.get(key);
  if (!entry) return Infinity;
  return Date.now() - entry.savedAt;
}
