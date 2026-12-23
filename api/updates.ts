import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getFeed } from '../services/news/feed.js';

export const config = { maxDuration: 30 };

const UNAVAILABLE_MESSAGE = 'We could not load the updates just now. Please try again shortly.';

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  try {
    const data = await getFeed();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.status(200).json(data);
  } catch (err) {
    console.error('[/api/updates]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: UNAVAILABLE_MESSAGE });
  }
}
