import type { OfficialNews, OfficialNewsItem, OfficialRuleItem } from '../types.js';

const GOVUK_BASE = 'https://www.gov.uk';
const NEWS_ENDPOINT = `${GOVUK_BASE}/api/search.json`;
const RULES_ENDPOINT = `${GOVUK_BASE}/api/content/government/collections/immigration-rules-statement-of-changes`;
const REQUEST_TIMEOUT_MS = 8000;

const TAXONOMY_IDS = [
  '29480b00-dc4d-49a0-b48c-25dda8569325',
  'c64eb759-93ff-4bfd-86f2-16753fc1e062',
  '262e9ea7-90fc-4ac8-8aa7-fc294282a1d4',
  '08a8a69f-2825-4fe2-a4cf-c83458a5629e',
  'fa13521f-9285-45b0-bd65-4a472a8037e7',
];

const NEWS_FIELDS = [
  'title',
  'description',
  'link',
  'public_timestamp',
  'content_store_document_type',
];

function newsUrl(): string {
  const params = new URLSearchParams();
  for (const id of TAXONOMY_IDS) {
    params.append('filter_part_of_taxonomy_tree[]', id);
  }
  params.append('filter_content_purpose_supergroup', 'news_and_communications');
  params.append('reject_content_store_document_type', 'case_study');
  params.append('reject_organisations', 'border-force');
  params.append('order', '-public_timestamp');
  params.append('count', '40');
  for (const field of NEWS_FIELDS) {
    params.append('fields[]', field);
  }
  return `${NEWS_ENDPOINT}?${params.toString()}`;
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`GOV.UK request failed with status ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTitle(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function validGovPath(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('/') ? value : null;
}

function parseDate(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function documentTypeLabel(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) return '';
  const words = value.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function parseNews(payload: unknown): OfficialNewsItem[] {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error('GOV.UK news response had an unexpected shape.');
  }

  const entries: { ms: number; item: OfficialNewsItem }[] = [];
  for (const raw of payload.results) {
    if (!isRecord(raw)) continue;
    const title = validTitle(raw.title);
    const path = validGovPath(raw.link);
    const ms = parseDate(raw.public_timestamp);
    if (!title || !path || ms === null) continue;
    entries.push({
      ms,
      item: {
        title,
        summary: typeof raw.description === 'string' ? raw.description : '',
        date: raw.public_timestamp as string,
        url: `${GOVUK_BASE}${path}`,
        type: documentTypeLabel(raw.content_store_document_type),
      },
    });
  }

  if (entries.length === 0) {
    throw new Error('GOV.UK news response had no usable items.');
  }

  entries.sort((a, b) => b.ms - a.ms);
  return entries.map(entry => entry.item);
}

function parseRules(payload: unknown): OfficialRuleItem[] {
  if (!isRecord(payload) || !isRecord(payload.links) || !Array.isArray(payload.links.documents)) {
    throw new Error('GOV.UK rules response had an unexpected shape.');
  }

  const entries: { ms: number; item: OfficialRuleItem }[] = [];
  for (const raw of payload.links.documents) {
    if (!isRecord(raw)) continue;
    const title = validTitle(raw.title);
    const path = validGovPath(raw.base_path);
    const ms = parseDate(raw.public_updated_at);
    if (!title || !path || ms === null) continue;
    entries.push({
      ms,
      item: {
        title,
        date: raw.public_updated_at as string,
        url: `${GOVUK_BASE}${path}`,
      },
    });
  }

  if (entries.length === 0) {
    throw new Error('GOV.UK rules response had no usable items.');
  }

  entries.sort((a, b) => b.ms - a.ms);
  return entries.slice(0, 5).map(entry => entry.item);
}

export async function fetchOfficialNews(): Promise<OfficialNews> {
  const [news, rules] = await Promise.all([
    fetchJson(newsUrl()).then(parseNews),
    fetchJson(RULES_ENDPOINT).then(parseRules),
  ]);
  return {
    news,
    rules,
    checkedAt: new Date().toISOString(),
  };
}
