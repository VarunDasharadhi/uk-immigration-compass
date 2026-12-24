// server.js
// Express server: serves the built SPA and proxies all /api/* calls to the
// server-side AI service so API keys never reach the browser.

// Load env from .env.local then .env (Node 24+ built-in, no dotenv dependency)
for (const file of ['.env.local', '.env']) {
  try { process.loadEnvFile(file); } catch { /* file absent — fine */ }
}

import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import compression from 'compression';
import * as aiService from './services/aiService.js';
import * as companiesHouse from './services/companiesHouse.js';
import * as alerts from './services/alerts.js';
import { getFeed, getArchive } from './services/news/feed.js';
import { queryDirectoryFromStore, isValidIndustryId } from './services/sponsorDirectory.js';
import { sponsorCacheControl } from './services/edgeCache.js';
import * as cache from './services/cache.js';

const serverFile = fileURLToPath(import.meta.url);
const serverDir = path.dirname(serverFile);
const distPath = path.resolve(serverDir, 'dist');

const PORT = process.env.PORT || 10000;
const NODE_ENV = process.env.NODE_ENV || 'development';

const app = express();

// ─── middleware ──────────────────────────────────────────────────────────────

app.use(compression());
app.use(express.json());

// Permissive CORS so the Vite dev server (:3000) can call the API server (:10000)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ─── API routes ───────────────────────────────────────────────────────────────

const LAST_SUCCESS_KEY = 'health:last-success:v1';
const HEALTH_REQUIRED_STEPS = ['refreshPetitions', 'refreshSponsorRegister', 'refreshAllHistoryBuckets', 'publishSponsorStore'];
const HEALTH_STALE_AFTER_MS = 48 * 60 * 60 * 1000;

function toLastSuccess(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  for (const [step, iso] of Object.entries(raw)) {
    if (typeof iso === 'string') result[step] = iso;
  }
  return result;
}

app.get('/api/health', async (_req, res) => {
  let lastSuccess = {};
  let redisError = false;
  try {
    lastSuccess = toLastSuccess(await cache.getFresh(LAST_SUCCESS_KEY));
  } catch (err) {
    console.error('[Health] Failed to read last success:', err);
    redisError = true;
    lastSuccess = {};
  }

  const now = Date.now();
  const stale = HEALTH_REQUIRED_STEPS.filter(step => {
    const iso = lastSuccess[step];
    if (!iso) return true;
    const time = Date.parse(iso);
    return !Number.isFinite(time) || now - time > HEALTH_STALE_AFTER_MS;
  });
  const status = redisError ? 'unknown' : stale.length === 0 ? 'ok' : 'stale';

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    status,
    ts: new Date().toISOString(),
    env: NODE_ENV,
    lastSuccess,
    stale,
  });
});

app.get('/api/updates', async (_req, res) => {
  try {
    const data = await getFeed();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.status(200).json(data);
  } catch (err) {
    console.error('[/api/updates]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: 'We could not load the updates just now. Please try again shortly.' });
  }
});

app.get('/api/updates-archive', async (_req, res) => {
  try {
    const items = await getArchive();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.status(200).json({ items });
  } catch (err) {
    console.error('[/api/updates-archive]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: 'We could not load the updates just now. Please try again shortly.' });
  }
});

app.get('/api/petitions', async (_req, res) => {
  try {
    const data = await aiService.getPetitions();
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=3600');
    res.json(data);
  } catch (err) {
    console.error('[/api/petitions]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: 'Something went wrong fetching petitions.' });
  }
});

const LETTER_PAUSED_ERROR = 'The letter tool is switched off. To find a regulated immigration adviser, see https://www.gov.uk/find-an-immigration-adviser';

app.post('/api/simplify', (_req, res) => {
  res.status(410).json({ error: LETTER_PAUSED_ERROR });
});

app.get('/api/sponsor-status', async (req, res) => {
  const companyName = String(req.query.companyName || '').trim();
  if (!companyName) {
    return res.status(400).json({ error: 'companyName query param is required' });
  }
  const town = String(req.query.town || '').trim();
  if (town.length > 100) {
    return res.status(400).json({ error: 'town query param must be 100 characters or fewer' });
  }
  try {
    const data = await aiService.checkSponsor(companyName, town || undefined);
    const stamp = typeof aiService.getSponsorDataStamp === 'function'
      ? await aiService.getSponsorDataStamp()
      : null;
    res.setHeader('Cache-Control', sponsorCacheControl(stamp));
    res.json(data);
  } catch (err) {
    console.error('[/api/sponsor-status]', err);
    res.setHeader('Cache-Control', 'no-store');
    const message =
      err instanceof Error && err.message === aiService.SPONSOR_REGISTER_UNAVAILABLE_MESSAGE
        ? err.message
        : 'Something went wrong checking sponsor status.';
    res.status(500).json({ error: message });
  }
});

app.get('/api/sponsor-news', async (_req, res) => {
  try {
    const data = await aiService.getSponsorNews();
    res.json(data);
  } catch (err) {
    console.error('[/api/sponsor-news]', err);
    res.status(500).json({ error: 'Something went wrong fetching sponsor news.' });
  }
});

app.get('/api/sponsor-changes', async (_req, res) => {
  try {
    const data = await aiService.getRecentSponsorMovements();
    // The prepared store changes nightly. Cache only to the next UTC midnight
    // so a fresh publish is picked up promptly. An empty summary means the
    // register did not load: never let the edge keep it.
    if (data.date) {
      const stamp = typeof aiService.getSponsorDataStamp === 'function'
        ? await aiService.getSponsorDataStamp()
        : null;
      res.setHeader('Cache-Control', sponsorCacheControl(stamp));
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }
    res.json(data);
  } catch (err) {
    console.error('[/api/sponsor-changes]', err);
    res.setHeader('Cache-Control', 'no-store');
    res.status(500).json({ error: 'Something went wrong loading recent sponsor changes.' });
  }
});

app.get('/api/sponsor-directory', async (req, res) => {
  const industry = String(req.query.industry || 'all').trim();
  if (!isValidIndustryId(industry)) {
    return res.status(400).json({ error: 'Invalid industry parameter.' });
  }
  const route = req.query.route ? String(req.query.route).trim() : 'all';
  const q = String(req.query.q || '').trim().slice(0, 100);
  const page = parseInt(String(req.query.page || '1'), 10);
  if (!Number.isFinite(page) || page < 1) {
    return res.status(400).json({ error: 'Invalid page parameter.' });
  }
  const rawPageSize = parseInt(String(req.query.pageSize || '24'), 10);
  if (!Number.isFinite(rawPageSize) || rawPageSize < 1) {
    return res.status(400).json({ error: 'Invalid pageSize parameter.' });
  }
  const pageSize = Math.min(rawPageSize, 100);
  try {
    const data = await queryDirectoryFromStore({ industry, route, q, page, pageSize });
    const stamp = typeof aiService.getSponsorDataStamp === 'function'
      ? await aiService.getSponsorDataStamp()
      : null;
    res.setHeader('Cache-Control', sponsorCacheControl(stamp));
    res.json(data);
  } catch (err) {
    console.error('[/api/sponsor-directory]', err);
    res.setHeader('Cache-Control', 'no-store');
    const message =
      err instanceof Error && /sponsor register/i.test(err.message)
        ? err.message
        : 'Something went wrong loading the sponsor directory.';
    res.status(500).json({ error: message });
  }
});

app.get('/api/company-lookup', async (req, res) => {
  const companyName = String(req.query.companyName || '').trim();
  if (!companyName) {
    return res.status(400).json({ error: 'companyName query param is required' });
  }
  try {
    const data = await companiesHouse.lookupCompany(companyName);
    res.json(data);
  } catch (err) {
    console.error('[/api/company-lookup]', err);
    res.json({ companiesHouseUrl: null, natureOfBusiness: null });
  }
});

// ─── email alerts ─────────────────────────────────────────────────────────────
// No dedicated api/alerts.ts: api/ is at Vercel Hobby's 12-function cap, so
// these ride on the api/index.ts catch-all (this Express app) in production.

app.post('/api/alerts/subscribe', (_req, res) => {
  res.status(410).json({ error: 'New email sign-ups are closed.' });
});

app.get('/api/alerts/confirm', async (req, res) => {
  const token = String(req.query.token || '');
  try {
    const ok = await alerts.confirmSubscriber(token);
    res
      .status(ok ? 200 : 404)
      .type('html')
      .send(ok ? alerts.confirmationPage() : alerts.invalidTokenPage());
  } catch (err) {
    console.error('[/api/alerts/confirm]', err);
    res.status(500).type('html').send(alerts.invalidTokenPage());
  }
});

app.get('/api/alerts/unsubscribe', async (req, res) => {
  const token = String(req.query.token || '');
  try {
    const ok = await alerts.unsubscribeByToken(token);
    res
      .status(ok ? 200 : 404)
      .type('html')
      .send(ok ? alerts.unsubscribePage() : alerts.invalidTokenPage());
  } catch (err) {
    console.error('[/api/alerts/unsubscribe]', err);
    res.status(500).type('html').send(alerts.invalidTokenPage());
  }
});

// ─── static SPA ──────────────────────────────────────────────────────────────

app.use(express.static(distPath, {
  maxAge: NODE_ENV === 'production' ? '1d' : 0,
  etag: false,
}));

// SPA fallback for client-side tab navigation
app.get('*', (_req, res) => {
  res.sendFile(path.join(distPath, 'index.html'));
});

// ─── start ────────────────────────────────────────────────────────────────────

// Load disk cache and kick off background warm-up + daily midnight refresh.
// Called at module load time so it runs in both Express server and Vercel serverless.
aiService.initCache();

// Pick up an industry map rebuilt by another instance (stored in the shared
// cache) — dynamic import so the cron-only download/streaming machinery stays
// out of the normal boot path.
import('./services/industryMapRefresh.js')
  .then(m => m.applyStoredIndustryMap())
  .catch(err => console.error('[IndustryMap] Boot pickup failed:', err));

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

export default app;
