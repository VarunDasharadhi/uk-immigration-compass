import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT_PATH = resolve(process.cwd(), 'scripts', 'generate-archive-prerender.mjs');
const ARCHIVE_URL = 'https://uk-immigration-compass.vercel.app/updates/archive';
const ARCHIVE_TITLE = 'UK Immigration Updates Archive | UK Immigration Compass';
const ARCHIVE_DESCRIPTION = 'Our news is paused. Last updated 30 November 2026.';
const NEWS_PAUSED_TEXT =
  'Last updated: 30 November 2026. We are not adding new items, so check GOV.UK for the current rules.';

const TEMPLATE = `<!doctype html>
<html lang="en-GB">
  <head>
    <title>Old title</title>
    <meta name="description" content="Old description" />
    <meta name="robots" content="index, follow" />
    <meta property="og:title" content="Old Open Graph title" />
    <meta property="og:description" content="Old Open Graph description" />
    <meta property="og:url" content="https://uk-immigration-compass.vercel.app/" />
    <meta name="twitter:title" content="Old Twitter title" />
    <meta name="twitter:description" content="Old Twitter description" />
    <meta name="twitter:url" content="https://uk-immigration-compass.vercel.app/" />
    <link rel="canonical" href="https://uk-immigration-compass.vercel.app/" />
    <script type="application/ld+json">{"@type":"FAQPage","mainEntity":[]}</script>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/js/app.js"></script>
  </body>
</html>`;

const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://uk-immigration-compass.vercel.app/</loc>
    <lastmod>2026-01-01</lastmod>
  </url>
  <url>
    <loc>${ARCHIVE_URL}</loc>
    <lastmod>2026-01-01</lastmod>
  </url>
</urlset>`;

const GOV_LINKS = [
  ['https://www.gov.uk/browse/visas-immigration', 'Visas and immigration on GOV.UK'],
  ['https://www.gov.uk/government/organisations/uk-visas-and-immigration', 'UK Visas and Immigration'],
  ['https://www.gov.uk/guidance/immigration-rules', 'Immigration Rules'],
  ['https://www.gov.uk/government/collections/immigration-rules-statement-of-changes', 'Changes to the Immigration Rules'],
];

function runGenerator(distDir: string) {
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ARCHIVE_PRERENDER_DIST_DIR: distDir,
    },
    encoding: 'utf8',
  });
}

function jsonLdFrom(html: string): Record<string, any> {
  const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (!match) throw new Error('No JSON-LD found.');
  return JSON.parse(match[1]);
}

describe('archive prerender generator', () => {
  it('writes the paused archive page from index.html and leaves the sitemap alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'uk-archive-prerender-'));
    try {
      const distDir = join(root, 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(join(distDir, 'index.html'), TEMPLATE, 'utf8');
      writeFileSync(join(distDir, 'sitemap.xml'), SITEMAP, 'utf8');

      const result = runGenerator(distDir);
      expect(result.status).toBe(0);

      const html = readFileSync(join(distDir, 'updates', 'archive', 'index.html'), 'utf8');
      expect(html).toContain(`<title>${ARCHIVE_TITLE}</title>`);
      expect(html).toContain(`<meta name="description" content="${ARCHIVE_DESCRIPTION}">`);
      expect(html).toContain('<meta name="robots" content="index, follow">');
      expect(html).toContain(`<meta property="og:title" content="${ARCHIVE_TITLE}">`);
      expect(html).toContain(`<meta property="og:description" content="${ARCHIVE_DESCRIPTION}">`);
      expect(html).toContain(`<meta property="og:url" content="${ARCHIVE_URL}">`);
      expect(html).toContain(`<meta name="twitter:title" content="${ARCHIVE_TITLE}">`);
      expect(html).toContain(`<meta name="twitter:description" content="${ARCHIVE_DESCRIPTION}">`);
      expect(html).toContain(`<meta name="twitter:url" content="${ARCHIVE_URL}">`);
      expect(html).toContain(`<link rel="canonical" href="${ARCHIVE_URL}">`);

      const jsonLd = jsonLdFrom(html);
      expect(jsonLd['@type']).toBe('CollectionPage');
      expect(jsonLd.url).toBe(ARCHIVE_URL);
      expect(jsonLd.description).toBe(ARCHIVE_DESCRIPTION);
      expect(jsonLd.mainEntity).toBeUndefined();
      expect(html).not.toContain('FAQPage');
      expect(html).not.toContain('ItemList');

      expect((html.match(/<h1\b/gi) || []).length).toBe(1);
      expect(html).toContain('Update Archive');
      expect(html).toContain('Our news is paused.');
      expect(html).toContain('News is paused');
      expect(html).toContain(NEWS_PAUSED_TEXT);
      for (const [href, label] of GOV_LINKS) {
        expect(html).toContain(
          `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
        );
      }
      expect(html).toContain('<a class="font-semibold text-blue-700 underline" href="/">Back to UK Immigration Compass</a>');
      expect(html).not.toMatch(/daily/i);

      expect(readFileSync(join(distDir, 'sitemap.xml'), 'utf8')).toBe(SITEMAP);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when the built index.html has no empty root element', () => {
    const root = mkdtempSync(join(tmpdir(), 'uk-archive-prerender-missing-root-'));
    try {
      const distDir = join(root, 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(join(distDir, 'index.html'), '<html><head><title>No root</title></head><body></body></html>', 'utf8');

      const result = runGenerator(distDir);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('empty root element');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
