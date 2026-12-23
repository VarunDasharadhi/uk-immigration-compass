import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqual } from 'crypto';
import { refreshPetitions, refreshSponsorRegister, refreshAllHistoryBuckets } from '../../services/aiService.js';
import { runExplanations } from '../../services/explainNews.js';
import * as cache from '../../services/cache.js';

const LAST_SUCCESS_KEY = 'health:last-success:v1';

if (!process.env.CRON_SECRET) {
  console.warn('[Cron] CRON_SECRET is not set, so /api/cron/refresh will reject all requests until it is configured.');
}

// Constant-time comparison so response timing can't be used to guess the
// secret byte-by-byte; also fails closed (missing/misconfigured secret means
// deny, not skip the check).
function isAuthorized(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(header);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (!isAuthorized(req.headers['authorization'], process.env.CRON_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const tasks: [string, () => Promise<unknown>][] = [
    ['refreshPetitions', refreshPetitions],
    ['refreshSponsorRegister', refreshSponsorRegister],
    ['refreshAllHistoryBuckets', refreshAllHistoryBuckets],
    ['explainNews', runExplanations],
  ];
  const results = await Promise.allSettled(tasks.map(([, refresh]) => refresh()));
  const failed: string[] = [];
  const succeeded: Record<string, string> = {};
  results.forEach((result, i) => {
    const step = tasks[i][0];
    if (result.status === 'rejected') {
      failed.push(step);
      console.error(`[Cron] ${step} failed:`, result.reason);
      return;
    }
    if (step === 'explainNews') {
      const value = result.value as { skipped?: unknown } | null | undefined;
      if (value && typeof value === 'object' && value.skipped) return;
    }
    succeeded[step] = new Date().toISOString();
  });

  if (Object.keys(succeeded).length > 0) {
    try {
      const stored = await cache.getFresh(LAST_SUCCESS_KEY);
      let existing: Record<string, string> = {};
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        for (const [step, iso] of Object.entries(stored)) {
          if (typeof iso === 'string') existing[step] = iso;
        }
      }
      await cache.set(LAST_SUCCESS_KEY, { ...existing, ...succeeded });
    } catch (err) {
      console.error('[Cron] Failed to record last success:', err);
    }
  }

  if (failed.length > 0) {
    return res.status(500).json({ ok: false, failed });
  }
  return res.json({ ok: true, ts: new Date().toISOString() });
}
