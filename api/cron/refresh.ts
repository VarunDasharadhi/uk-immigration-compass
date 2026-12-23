import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqual } from 'crypto';
import { refreshPetitions, refreshSponsorRegister, refreshAllHistoryBuckets } from '../../services/aiService.js';
import { runExplanations } from '../../services/explainNews.js';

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
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      failed.push(tasks[i][0]);
      console.error(`[Cron] ${tasks[i][0]} failed:`, result.reason);
    }
  });
  if (failed.length > 0) {
    return res.status(500).json({ ok: false, failed });
  }
  return res.json({ ok: true, ts: new Date().toISOString() });
}
