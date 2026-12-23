import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SITE_NAME = 'UK Immigration Compass';
const SITE_URL = 'https://uk-immigration-compass.vercel.app';
const ARCHIVE_PATH = '/updates/archive';
const ARCHIVE_URL = `${SITE_URL}${ARCHIVE_PATH}`;
const ARCHIVE_TITLE = 'UK Immigration Updates Archive';
const VISIBLE_ARCHIVE_TITLE = 'Update Archive';
const ARCHIVE_DESCRIPTION = 'Our news is paused. Last updated 30 November 2026.';
const NEWS_PAUSED_TEXT =
  'Last updated: 30 November 2026. We are not adding new items, so check GOV.UK for the current rules.';
const DEFAULT_DIST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');

const GOV_LINKS = [
  {
    href: 'https://www.gov.uk/browse/visas-immigration',
    label: 'Visas and immigration on GOV.UK',
  },
  {
    href: 'https://www.gov.uk/government/organisations/uk-visas-and-immigration',
    label: 'UK Visas and Immigration',
  },
  {
    href: 'https://www.gov.uk/guidance/immigration-rules',
    label: 'Immigration Rules',
  },
  {
    href: 'https://www.gov.uk/government/collections/immigration-rules-statement-of-changes',
    label: 'Changes to the Immigration Rules',
  },
];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderArchiveBody() {
  const links = GOV_LINKS.map(
    link =>
      `<li><a href="${escapeHtml(link.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a></li>`
  ).join('\n            ');

  return `
    <main class="min-h-screen bg-slate-50 px-4 py-10 text-slate-900 sm:px-6">
      <article class="mx-auto max-w-3xl">
        <header class="rounded-3xl bg-slate-900 px-6 py-10 text-center text-white sm:px-10">
          <p class="text-sm font-semibold uppercase tracking-wider text-blue-200">UK Immigration Compass</p>
          <h1 class="mt-3 text-3xl font-extrabold sm:text-4xl">${escapeHtml(VISIBLE_ARCHIVE_TITLE)}</h1>
          <p class="mx-auto mt-4 max-w-2xl text-lg leading-relaxed text-slate-200">Our news is paused.</p>
        </header>
        <section class="mt-8 rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
          <h2 class="text-2xl font-bold text-slate-900">News is paused</h2>
          <p class="mt-3 leading-relaxed text-slate-600">${escapeHtml(NEWS_PAUSED_TEXT)}</p>
          <ul class="mt-5 space-y-2">
            ${links}
          </ul>
        </section>
        <p class="mt-8 text-center">
          <a class="font-semibold text-blue-700 underline" href="/">Back to UK Immigration Compass</a>
        </p>
      </article>
    </main>`;
}

function jsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    '@id': ARCHIVE_URL,
    url: ARCHIVE_URL,
    name: ARCHIVE_TITLE,
    description: ARCHIVE_DESCRIPTION,
    inLanguage: 'en-GB',
  };
}

function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function upsertMeta(html, kind, key, content) {
  const pattern = new RegExp(
    `<meta\\b(?=[^>]*\\b${kind}=["']${escapeRegExp(key)}["'])[^>]*>`,
    'i'
  );
  const tag = `<meta ${kind}="${key}" content="${escapeHtml(content)}">`;
  return pattern.test(html) ? html.replace(pattern, tag) : html.replace('</head>', `${tag}\n  </head>`);
}

function upsertCanonical(html, url) {
  const pattern = /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/i;
  const tag = `<link rel="canonical" href="${escapeHtml(url)}">`;
  return pattern.test(html) ? html.replace(pattern, tag) : html.replace('</head>', `${tag}\n  </head>`);
}

function replaceTitle(html, title) {
  const pattern = /<title\b[^>]*>[\s\S]*?<\/title>/i;
  const tag = `<title>${escapeHtml(title)} | ${SITE_NAME}</title>`;
  return pattern.test(html) ? html.replace(pattern, tag) : html.replace('</head>', `${tag}\n  </head>`);
}

function replaceJsonLd(html, value) {
  const pattern = /<script\b(?=[^>]*\btype=["']application\/ld\+json["'])[^>]*>[\s\S]*?<\/script>/gi;
  const tag = `<script type="application/ld+json">${jsonForScript(value)}</script>`;
  let replaced = false;
  const result = html.replace(pattern, () => {
    if (replaced) return '';
    replaced = true;
    return tag;
  });
  return replaced ? result : result.replace('</head>', `${tag}\n  </head>`);
}

function buildArchiveHtml(template) {
  let html = template;
  html = replaceTitle(html, ARCHIVE_TITLE);
  html = upsertMeta(html, 'name', 'description', ARCHIVE_DESCRIPTION);
  html = upsertMeta(html, 'name', 'robots', 'index, follow');
  html = upsertMeta(html, 'property', 'og:title', `${ARCHIVE_TITLE} | ${SITE_NAME}`);
  html = upsertMeta(html, 'property', 'og:description', ARCHIVE_DESCRIPTION);
  html = upsertMeta(html, 'property', 'og:url', ARCHIVE_URL);
  html = upsertMeta(html, 'name', 'twitter:title', `${ARCHIVE_TITLE} | ${SITE_NAME}`);
  html = upsertMeta(html, 'name', 'twitter:description', ARCHIVE_DESCRIPTION);
  html = upsertMeta(html, 'name', 'twitter:url', ARCHIVE_URL);
  html = upsertCanonical(html, ARCHIVE_URL);
  html = replaceJsonLd(html, jsonLd());

  const rootPattern = /<div\b[^>]*\bid=["']root["'][^>]*>\s*<\/div>/i;
  if (!rootPattern.test(html)) {
    throw new Error('Built index.html does not contain an empty root element.');
  }
  html = html.replace(rootPattern, `<div id="root" data-archive-prerender="true">\n${renderArchiveBody()}\n  </div>`);
  return `${html}\n`;
}

export async function generateArchivePrerender({
  distDir = process.env.ARCHIVE_PRERENDER_DIST_DIR || DEFAULT_DIST_DIR,
} = {}) {
  const root = resolve(distDir);
  const indexOutput = resolve(root, 'index.html');
  const archiveOutput = resolve(root, 'updates', 'archive', 'index.html');
  const template = await readFile(indexOutput, 'utf8');
  await mkdir(dirname(archiveOutput), { recursive: true });
  await writeFile(archiveOutput, buildArchiveHtml(template), 'utf8');
  console.log('[archive-prerender] Wrote dist/updates/archive/index.html.');
}

const entryPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === entryPath) {
  generateArchivePrerender().catch(error => {
    console.error(`[archive-prerender] Build failed: ${error.message}`);
    process.exitCode = 1;
  });
}
