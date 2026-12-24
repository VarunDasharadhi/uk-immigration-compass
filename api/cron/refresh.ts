import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqual } from 'crypto';
import { refreshPetitions, refreshSponsorRegister, refreshAllHistoryBuckets, getSponsorDataStamp } from '../../services/aiService.js';
import { runNews } from '../../services/news/run.js';
import * as cache from '../../services/cache.js';
import { publishSponsorStore, warmSite } from '../../services/publishSponsors.js';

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

function isPreparedToday(builtAt: string): boolean {
  const parsed = Date.parse(builtAt);
  if (!Number.isFinite(parsed)) return false;
  const now = new Date();
  const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return parsed >= dayStart;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const startedAt = new Date();
  if (!isAuthorized(req.headers['authorization'], process.env.CRON_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const failed: string[] = [];
  const successes: Record<string, string> = {};
  const step = req.query && req.query.step ? String(req.query.step) : '';

  async function recordSuccesses(updates: Record<string, string>): Promise<void> {
    if (Object.keys(updates).length === 0) return;
    Object.assign(successes, updates);
    try {
      const stored = await cache.getFresh(LAST_SUCCESS_KEY);
      let existing: Record<string, string> = {};
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        for (const [step, iso] of Object.entries(stored)) {
          if (typeof iso === 'string') existing[step] = iso;
        }
      }
      await cache.set(LAST_SUCCESS_KEY, { ...existing, ...successes });
    } catch (err) {
      console.error('[Cron] Failed to record last success:', err);
    }
  }

  async function runSponsorSteps(): Promise<{
    failed: string[];
    successes: Record<string, string>;
  }> {
    const stepFailed: string[] = [];
    const coreTasks: [string, () => Promise<unknown>][] = [
      ['refreshSponsorRegister', () => refreshSponsorRegister({ strict: true })],
      ['refreshAllHistoryBuckets', () => refreshAllHistoryBuckets({ strict: true })],
    ];
    const coreResults = await Promise.allSettled(coreTasks.map(([, refresh]) => refresh()));
    let registerOk = false;
    let historyOk = false;
    const coreSuccesses: Record<string, string> = {};
    coreResults.forEach((result, i) => {
      const name = coreTasks[i][0];
      if (result.status === 'rejected') {
        stepFailed.push(name);
        console.error(`[Cron] ${name} failed:`, result.reason);
        return;
      }
      coreSuccesses[name] = new Date().toISOString();
      if (name === 'refreshSponsorRegister') registerOk = true;
      if (name === 'refreshAllHistoryBuckets') historyOk = true;
    });

    if (registerOk && historyOk) {
      try {
        const published = await publishSponsorStore();
        if (published !== null) {
          coreSuccesses.publishSponsorStore = new Date().toISOString();
        }
      } catch (err) {
        stepFailed.push('publishSponsorStore');
        console.error('[Cron] publishSponsorStore failed:', err);
      }
    } else {
      stepFailed.push('publishSponsorStore');
    }

    await warmSite();
    return { failed: stepFailed, successes: coreSuccesses };
  }

  if (step === 'sponsors') {
    let skip = false;
    try {
      const stamp = await getSponsorDataStamp();
      if (stamp && isPreparedToday(stamp)) skip = true;
    } catch (err) {
      console.error('[Cron] Sponsor store stamp read failed:', err);
    }
    if (skip) {
      return res.json({ ok: true, skipped: 'already prepared today' });
    }
    const sponsorResult = await runSponsorSteps();
    await recordSuccesses(sponsorResult.successes);
    failed.push(...sponsorResult.failed);
    if (failed.length > 0) {
      return res.status(500).json({ ok: false, failed });
    }
    return res.json({ ok: true, ts: new Date().toISOString() });
  }

  const onlyNews = step === 'news';

  if (!onlyNews) {
    const petitionsTask = (async (): Promise<{ ok: boolean; error?: unknown }> => {
      try {
        await refreshPetitions();
        return { ok: true };
      } catch (error) {
        return { ok: false, error };
      }
    })();
    const sponsorTask = runSponsorSteps();
    const [petitionResult, sponsorResult] = await Promise.all([petitionsTask, sponsorTask]);
    const combinedSuccesses: Record<string, string> = { ...sponsorResult.successes };
    if (petitionResult.ok) {
      combinedSuccesses.refreshPetitions = new Date().toISOString();
    } else {
      failed.push('refreshPetitions');
      console.error('[Cron] refreshPetitions failed:', petitionResult.error);
    }
    failed.push(...sponsorResult.failed);
    await recordSuccesses(combinedSuccesses);
  }

  const newsSuccesses: Record<string, string> = {};
  try {
    const value = await runNews({ startedAt });
    const skipped = value && typeof value === 'object' ? value.skipped : undefined;
    if (skipped === null || skipped === 'time-budget' || skipped === 'max-units') {
      newsSuccesses.news = new Date().toISOString();
    }
  } catch (err) {
    failed.push('news');
    console.error('[Cron] news failed:', err);
  }
  await recordSuccesses(newsSuccesses);

  if (failed.length > 0) {
    return res.status(500).json({ ok: false, failed });
  }
  return res.json({ ok: true, ts: new Date().toISOString() });
}
