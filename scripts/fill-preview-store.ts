/**
 * Fills the preview sponsor store from the public sources so preview deploys
 * can read it without touching production keys.
 */
const isPreview = process.env.VERCEL_ENV === 'preview';
const shouldFill = process.env.FILL_PREVIEW_STORE === '1';

if (!isPreview || !shouldFill) {
  process.exit(0);
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const cache = await import('../services/cache.js');
  const target = cache.getSponsorStoreClient('write');
  if (!target || target.prefix !== 'preview:') {
    throw new Error('Preview sponsor store target is not available with the preview prefix');
  }

  const originalLog = console.log;
  const originalInfo = console.info;
  const originalWarn = console.warn;
  const originalDebug = console.debug;
  const silence = () => {};
  console.log = silence;
  console.info = silence;
  console.warn = silence;
  console.debug = silence;

  let result: { bytes: number; registerRows: number; revokedCount: number } | null = null;
  try {
    const aiService = await import('../services/aiService.js');
    const { publishSponsorStore } = await import('../services/publishSponsors.js');
    await aiService.refreshSponsorRegister({ strict: true });
    await aiService.refreshAllHistoryBuckets({ strict: true });
    result = await publishSponsorStore();
    if (!result) throw new Error('Preview sponsor store did not publish');
  } finally {
    console.log = originalLog;
    console.info = originalInfo;
    console.warn = originalWarn;
    console.debug = originalDebug;
  }

  const dbsize =
    typeof target.client.dbsize === 'function' ? await target.client.dbsize() : 0;
  const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
  console.log(`[FillPreviewStore] register rows: ${result.registerRows}`);
  console.log(`[FillPreviewStore] removed companies: ${result.revokedCount}`);
  console.log(`[FillPreviewStore] payload bytes: ${result.bytes}`);
  console.log(`[FillPreviewStore] seconds: ${seconds}`);
  console.log(`[FillPreviewStore] Redis DBSIZE: ${dbsize}`);
}

main().catch(err => {
  const message = err instanceof Error ? err.message : 'Preview store fill failed';
  console.error(`[FillPreviewStore] ${message}`);
  process.exit(1);
});
