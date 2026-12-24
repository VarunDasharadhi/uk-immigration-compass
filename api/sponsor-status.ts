import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as aiService from '../services/aiService.js';
import { checkRateLimit, clientKey } from '../services/rateLimit.js';
import { sponsorCacheControl } from '../services/edgeCache.js';

export const config = { maxDuration: 60 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const companyName = String(req.query.companyName || '').trim();
  if (!companyName) {
    return res.status(400).json({ error: 'companyName query param is required' });
  }
  if (companyName.length > 200) {
    return res.status(400).json({ error: 'companyName query param must be 200 characters or fewer' });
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
    const builtAt = typeof aiService.getSponsorDataStamp === 'function'
      ? await aiService.getSponsorDataStamp()
      : null;
    // checkSponsor answers from the prepared sponsor store when one exists and
    // only falls back to loading the register when there is no store.
    const data = await aiService.checkSponsor(companyName, town || undefined);
    // The store is prepared nightly. Cache only to the next UTC midnight so a
    // fresh publish is picked up promptly; cached answers never outlive the day.
    res.setHeader('Cache-Control', sponsorCacheControl(builtAt));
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
