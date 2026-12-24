/**
 * publishSponsors.ts
 * Builds the sponsor store payload from loaded data and warms the production site.
 */

import * as aiService from './aiService.js';
import * as cache from './cache.js';
import * as sponsorStore from './sponsorStore.js';
import { buildDirectoryStorePayloadForPublish } from './sponsorDirectory.js';

export async function publishSponsorStore(
  options: sponsorStore.PublishStoreOptions = {}
): Promise<sponsorStore.PublishStoreResult | null> {
  const getter = (cache as any).getSponsorStoreClient;
  if (typeof getter !== 'function') return null;
  const target = getter('write') as sponsorStore.SponsorStoreTarget | null;
  if (!target) return null;

  const register = aiService.getLoadedRegisterEntries();
  if (register.length === 0) {
    throw new Error('Sponsor register is not loaded');
  }
  const revoked = aiService.getLoadedRevokedEntries();
  const ledgerEntries = await aiService.readAllHistoryEntriesWithPrefix();
  const ledger = ledgerEntries.map(({ prefix, record }) => ({
    prefix,
    date: record.date,
    type: record.type,
    company: record.data.company,
    city: record.data.city ?? '',
    tiers: record.data.tiers ?? [],
  }));
  const movements = await aiService.computeSponsorMovementsForPublish();
  const directory = buildDirectoryStorePayloadForPublish();

  return sponsorStore.publishStore(
    target,
    {
      register,
      revoked,
      ledger,
      movements,
      directory,
    },
    options
  );
}

const WARM_REQUEST_TIMEOUT_MS = 8000;
const WARM_TOTAL_TIMEOUT_MS = 25000;
const WARM_CONCURRENCY = 4;
const WARM_COMPANIES = [
  'Tesco Stores Limited',
  'Deloitte LLP',
  'Amazon UK Services Ltd',
  'Barclays',
  'NHS',
];

function warmWithTimeout(url: string, timeoutMs: number): Promise<void> {
  return new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const ctrl = new AbortController();
    timer = setTimeout(() => {
      ctrl.abort();
      done();
    }, timeoutMs);
    try {
      fetch(url, { method: 'GET', signal: ctrl.signal })
        .then(async resp => {
          if (!resp || !resp.ok) {
            console.warn(`[WarmSite] Request failed for ${url}`);
          } else {
            try {
              await (resp as any).text();
            } catch {
              // Reading the body is best effort only.
            }
          }
          done();
        })
        .catch(err => {
          console.warn(`[WarmSite] Request failed for ${url}:`, err);
          done();
        });
    } catch (err) {
      console.warn(`[WarmSite] Request failed for ${url}:`, err);
      done();
    }
  });
}

export async function warmSite(): Promise<void> {
  try {
    if (process.env.VERCEL_ENV !== 'production') return;
    const host = process.env.VERCEL_PROJECT_PRODUCTION_URL;
    if (!host) return;
    const base = `https://${host}`;
    const urls = [
      `${base}/`,
      `${base}/updates/archive`,
      `${base}/api/updates`,
      `${base}/api/updates-archive`,
      `${base}/api/petitions`,
      `${base}/api/sponsor-changes`,
      `${base}/api/sponsor-directory?industry=all&page=1&pageSize=24&route=all`,
      ...WARM_COMPANIES.map(
        name => `${base}/api/sponsor-status?companyName=${encodeURIComponent(name)}`
      ),
    ];
    const deadline = Date.now() + WARM_TOTAL_TIMEOUT_MS;
    let next = 0;
    const worker = async () => {
      while (true) {
        if (Date.now() >= deadline) return;
        const index = next++;
        if (index >= urls.length) return;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        await warmWithTimeout(urls[index], Math.min(WARM_REQUEST_TIMEOUT_MS, remaining));
      }
    };
    await Promise.all(Array.from({ length: WARM_CONCURRENCY }, worker));
  } catch (err) {
    console.warn('[WarmSite] Warm-up failed:', err);
  }
}
