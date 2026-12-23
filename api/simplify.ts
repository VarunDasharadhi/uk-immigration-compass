import type { VercelRequest, VercelResponse } from '@vercel/node';

export const config = { maxDuration: 60 };

const PAUSED_ERROR = 'The letter tool is switched off. To find a regulated immigration adviser, see https://www.gov.uk/find-an-immigration-adviser';

export default async function handler(_req: VercelRequest, res: VercelResponse) {
  return res.status(410).json({ error: PAUSED_ERROR });
}
