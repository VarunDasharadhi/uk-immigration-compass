import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as cache from '../services/cache.js';

const LAST_SUCCESS_KEY = 'health:last-success:v1';
const REQUIRED_STEPS = ['refreshPetitions', 'refreshSponsorRegister', 'refreshAllHistoryBuckets', 'publishSponsorStore'];
const STALE_AFTER_MS = 48 * 60 * 60 * 1000;

function toLastSuccess(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, string> = {};
  for (const [step, iso] of Object.entries(raw)) {
    if (typeof iso === 'string') result[step] = iso;
  }
  return result;
}

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  let lastSuccess: Record<string, string> = {};
  let redisError = false;

  try {
    lastSuccess = toLastSuccess(await cache.getFresh(LAST_SUCCESS_KEY));
  } catch (err) {
    console.error('[Health] Failed to read last success:', err);
    redisError = true;
    lastSuccess = {};
  }

  const now = Date.now();
  const stale = REQUIRED_STEPS.filter(step => {
    const iso = lastSuccess[step];
    if (!iso) return true;
    const time = Date.parse(iso);
    return !Number.isFinite(time) || now - time > STALE_AFTER_MS;
  });
  const status = redisError ? 'unknown' : stale.length === 0 ? 'ok' : 'stale';

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    status,
    ts: new Date().toISOString(),
    env: process.env.NODE_ENV || 'production',
    lastSuccess,
    stale,
  });
}
