import type { VercelRequest, VercelResponse } from '@vercel/node';
import { fetchNewsWithExplanations } from '../services/newsWithExplanations.js';

export const config = { maxDuration: 30 };

const UNAVAILABLE_MESSAGE = 'We could not reach GOV.UK just now. Please try again shortly.';

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  try {
    const data = await fetchNewsWithExplanations();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.status(200).json(data);
  } catch (err) {
    console.error('[/api/updates]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: UNAVAILABLE_MESSAGE });
  }
}
