import type { VercelRequest, VercelResponse } from '@vercel/node';
import { simplifyHandler } from '../services/jargon.js';

export const config = { maxDuration: 60 };

export default async function handler(req: VercelRequest, res: VercelResponse) {
  return simplifyHandler(req, res);
}
