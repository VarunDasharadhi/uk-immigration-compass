import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getArchive } from '../services/news/feed.js';

export const config = { maxDuration: 30 };

const UNAVAILABLE_MESSAGE = 'We could not load the updates just now. Please try again shortly.';

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  try {
    const items = await getArchive();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.status(200).json({ items });
  } catch (err) {
    console.error('[/api/updates-archive]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: UNAVAILABLE_MESSAGE });
  }
}
