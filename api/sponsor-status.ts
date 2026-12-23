import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as aiService from '../services/aiService.js';
import { checkRateLimit, clientKey } from '../services/rateLimit.js';

export const config = { maxDuration: 60 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const companyName = String(req.query.companyName || '').trim();
  if (!companyName) {
    return res.status(400).json({ error: 'companyName query param is required' });
  }
  const town = String(req.query.town || '').trim();
  if (town.length > 100) {
    return res.status(400).json({ error: 'town query param must be 100 characters or fewer' });
  }
  const { allowed } = await checkRateLimit(`sponsor-status:${clientKey(req)}`);
  if (!allowed) {
    return res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
  }
  try {
    // Register/revoked-index are in-memory only and this function runs
    // isolated from the cron job that normally populates them — load them
    // into this instance first if they aren't here yet.
    await aiService.ensureSponsorDataLoaded();
    const data = await aiService.checkSponsor(companyName, town || undefined);
    // Cache per-company results. Was s-maxage=3600, the only endpoint left on
    // an hourly edge TTL: the revalidation blocked instead of serving stale, so
    // the first visitor after every hour paid the full register download (8.5s
    // measured in production). The register only refreshes nightly, so an
    // answer cannot be fresher than a day regardless; this now matches every
    // other read endpoint.
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    res.status(200).json(data);
  } catch (err) {
    console.error('[/api/sponsor-status]', err);
    res.setHeader('Cache-Control', 'no-store');
    const plain = (aiService as { SPONSOR_REGISTER_UNAVAILABLE_MESSAGE?: string })
      .SPONSOR_REGISTER_UNAVAILABLE_MESSAGE;
    const message =
      plain && err instanceof Error && err.message === plain
        ? plain
        : 'Something went wrong checking sponsor status.';
    res.status(500).json({ error: message });
  }
}
