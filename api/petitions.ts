import type { VercelRequest, VercelResponse } from '@vercel/node';
import * as aiService from '../services/aiService.js';

export const config = { maxDuration: 60 };

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  try {
    const data = await aiService.getPetitions();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.status(200).json(data);
  } catch (err) {
    console.error('[/api/petitions]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: 'Something went wrong fetching petitions.' });
  }
}
