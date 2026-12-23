import type { ChangeUnit, DocKind, OfficialDoc } from './types.js';
import { htmlToPlainText } from '../govukText.js';
import { readPageText } from './backup.js';

const GOVUK_BASE = 'https://www.gov.uk';
const API_CONTENT_BASE = `${GOVUK_BASE}/api/content`;
const NEWS_ENDPOINT = `${GOVUK_BASE}/api/search.json`;
const RULES_COLLECTION_URL = `${API_CONTENT_BASE}/government/collections/immigration-rules-statement-of-changes`;
const REQUEST_TIMEOUT_MS = 10_000;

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

const DROPPED_NEWS_TYPES = new Set([
  'case_study',
  'asylum_support_decision',
  'correspondence',
]);

const STATEMENT_TYPES = new Set(['oral_statement', 'written_statement', 'speech']);

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'its',
  'new',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'under',
  'with',
]);

export const EXTRA_DOCUMENTS: OfficialDoc[] = [
  {
    url: 'https://www.gov.uk/government/publications/budget-2026-document',
    title: 'Budget 2026 document',
    description: '',
    kind: 'budget',
    published: '2026-10-28',
    updatedAt: '2026-10-28T00:00:00.000Z',
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTitle(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function validGovPath(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('/') ? value : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function dateInLondon(value: string): string | null {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(ms));
  const year = parts.find(part => part.type === 'year')?.value;
  const month = parts.find(part => part.type === 'month')?.value;
  const day = parts.find(part => part.type === 'day')?.value;
  if (!year || !month || !day) return null;
  return `${year}-${month}-${day}`;
}

function dateFromTitle(title: string): string | null {
  const match = title.match(
    /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/i
  );
  if (!match) return null;
  const day = Number(match[1]);
  const month = MONTHS.indexOf(match[2].toLowerCase()) + 1;
  if (month < 1 || day < 1) return null;
  return `${match[3]}-${pad2(month)}-${pad2(day)}`;
}

function newsKind(type: string): DocKind {
  if (STATEMENT_TYPES.has(type)) return 'statement';
  if (type.includes('consultation')) return 'consultation';
  return 'news';
}

export function parseNewsList(payload: unknown): OfficialDoc[] {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error('GOV.UK news response had an unexpected shape.');
  }

  const docs: OfficialDoc[] = [];
  for (const raw of payload.results) {
    if (!isRecord(raw)) continue;
    const title = validTitle(raw.title);
    const link = validGovPath(raw.link);
    const timestamp =
      typeof raw.public_timestamp === 'string' ? raw.public_timestamp.trim() : '';
    if (!title || !link || !timestamp) continue;
    const ms = Date.parse(timestamp);
    if (Number.isNaN(ms)) continue;
    const type =
      typeof raw.content_store_document_type === 'string'
        ? raw.content_store_document_type.trim().toLowerCase()
        : '';
    if (DROPPED_NEWS_TYPES.has(type)) continue;
    const published = dateInLondon(timestamp);
    if (!published) continue;
    docs.push({
      url: `${GOVUK_BASE}${link}`,
      title,
      description: typeof raw.description === 'string' ? raw.description : '',
      kind: newsKind(type),
      published,
      updatedAt: timestamp,
    });
  }

  docs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return docs;
}

export function parseRulesList(payload: unknown): OfficialDoc[] {
  if (
    !isRecord(payload) ||
    !isRecord(payload.links) ||
    !Array.isArray(payload.links.documents)
  ) {
    throw new Error('GOV.UK rules response had an unexpected shape.');
  }

  const docs: OfficialDoc[] = [];
  for (const raw of payload.links.documents) {
    if (!isRecord(raw)) continue;
    const title = validTitle(raw.title);
    const path = validGovPath(raw.base_path);
    const timestamp =
      typeof raw.public_updated_at === 'string' ? raw.public_updated_at.trim() : '';
    if (!title || !path || !timestamp) continue;
    const ms = Date.parse(timestamp);
    if (Number.isNaN(ms)) continue;
    const published = dateFromTitle(title) || dateInLondon(timestamp);
    if (!published) continue;
    docs.push({
      url: `${GOVUK_BASE}${path}`,
      title,
      description: '',
      kind: 'rules',
      published,
      updatedAt: timestamp,
    });
  }

  docs.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return docs;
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

function newsListUrl(start: number): string {
  const params = new URLSearchParams();
  for (const id of TAXONOMY_IDS) {
    params.append('filter_part_of_taxonomy_tree[]', id);
  }
  params.append('filter_content_purpose_supergroup', 'news_and_communications');
  params.append('reject_content_store_document_type', 'case_study');
  params.append('reject_organisations', 'border-force');
  params.append('order', '-public_timestamp');
  params.append('count', '100');
  params.append('start', String(start));
  for (const field of NEWS_FIELDS) {
    params.append('fields[]', field);
  }
  return `${NEWS_ENDPOINT}?${params.toString()}`;
}

async function fetchNewsSince(since: string): Promise<OfficialDoc[]> {
  const all: OfficialDoc[] = [];
  let start = 0;
  while (true) {
    const payload = await fetchJson(newsListUrl(start));
    if (!isRecord(payload) || !Array.isArray(payload.results)) {
      throw new Error('GOV.UK news response had an unexpected shape.');
    }
    const rawCount = payload.results.length;
    const page = parseNewsList(payload);
    all.push(...page);
    const hasOlder = page.some(doc => doc.published < since);
    if (hasOlder || rawCount < 100) break;
    if (rawCount === 0) break;
    start += 100;
  }
  return all;
}

function monthsBefore(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const total = year * 12 + (month - 1) - months;
  const targetYear = Math.floor(total / 12);
  const targetMonth = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  return `${targetYear}-${pad2(targetMonth)}-${pad2(targetDay)}`;
}

export async function listDocuments(options: {
  since: string;
  rulesSince?: string;
}): Promise<OfficialDoc[]> {
  const since = options.since;
  const rulesSince = options.rulesSince ?? monthsBefore(since, 12);
  const [news, rules] = await Promise.all([
    fetchNewsSince(since),
    fetchJson(RULES_COLLECTION_URL).then(parseRulesList),
  ]);
  const docs = [...news, ...rules, ...EXTRA_DOCUMENTS].filter(doc =>
    doc.kind === 'rules' ? doc.published >= rulesSince : doc.published >= since
  );
  docs.sort((a, b) => {
    if (a.published !== b.published) return a.published < b.published ? -1 : 1;
    if (a.kind === 'rules' && b.kind !== 'rules') return -1;
    if (a.kind !== 'rules' && b.kind === 'rules') return 1;
    return 0;
  });
  return docs;
}

function cleanText(html: string): string {
  return htmlToPlainText(html)
    .replace(/\s*\[footnote\s+\d+\]/gi, '')
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanHeading(html: string): string {
  return cleanText(html).replace(/\s+/g, ' ').trim();
}

function stripFootnotes(text: string): string {
  return text.replace(/\s*\[footnote\s+\d+\]/gi, '').trim();
}

function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

interface Heading {
  start: number;
  end: number;
  level: number;
  text: string;
}

function extractHeadings(html: string): Heading[] {
  const headings: Heading[] = [];
  const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    headings.push({
      start: match.index,
      end: match.index + match[0].length,
      level: Number(match[1]),
      text: cleanHeading(match[2]),
    });
  }
  return headings;
}

function extractBlocks(html: string): string[] {
  const blocks: string[] = [];
  const re = /<(li|p)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const text = cleanText(match[2]);
    if (text) blocks.push(text);
  }
  return blocks;
}

function extractOverviewItems(html: string, headings: Heading[]): string[] {
  const index = headings.findIndex(heading =>
    /what\s+does\s+the\s+legislation\s+do/i.test(heading.text)
  );
  if (index < 0) return [];
  const start = headings[index].end;
  const end = index + 1 < headings.length ? headings[index + 1].start : html.length;
  const blocks = extractBlocks(html.slice(start, end));
  let after42 = false;
  const items: string[] = [];
  for (const block of blocks) {
    if (!after42) {
      if (/\b4\.2\b/.test(block)) after42 = true;
      continue;
    }
    if (/^\d+\.\d+\b/.test(block)) continue;
    items.push(block);
  }
  return items;
}

function stemWord(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) {
    return word.slice(0, -1);
  }
  return word;
}

function tokenSet(text: string): Set<string> {
  const normalized = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const words = normalized.match(/[a-z0-9]+/g) || [];
  const tokens = new Set<string>();
  for (const word of words) {
    if (word.length <= 1 || STOP_WORDS.has(word)) continue;
    tokens.add(stemWord(word));
  }
  return tokens;
}

function similarity(a: string, b: string): { score: number; shared: number } {
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.size === 0 || tb.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const token of ta) {
    if (tb.has(token)) shared += 1;
  }
  return { score: (2 * shared) / (ta.size + tb.size), shared };
}

function isGenericSectionHeading(text: string): boolean {
  return /^what\s+is\s+being\s+done\s+and\s+why\??$/i.test(text.trim());
}

function findMinorHeadingIndex(headings: Heading[]): number {
  return headings.findIndex(heading => /other\s+minor\s+changes/i.test(heading.text));
}

function extractStartText(html: string, headings: Heading[]): string {
  const index = headings.findIndex(heading =>
    /how\s+has\s+the\s+law\s+changed/i.test(heading.text)
  );
  if (index < 0) return '';
  let end = html.length;
  for (let i = index + 1; i < headings.length; i += 1) {
    if (/why\s+was\s+this\s+approach/i.test(headings[i].text)) {
      end = headings[i].start;
      break;
    }
  }
  const blocks = extractBlocks(html.slice(headings[index].end, end));
  return blocks
    .filter(block => {
      if (/^6\.[12]\b/.test(block)) return false;
      return /effect|force/i.test(block);
    })
    .join('\n\n');
}

function extractRuleDates(statementHtml: string | null | undefined): string[] {
  if (!statementHtml) return [];
  const text = cleanText(statementHtml).replace(/\s+/g, ' ');
  const re =
    /shall\s+take\s+effect(?:\s+at\s+1500(?:\s*(?:GMT|BST))?)?\s+on\s+(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/gi;
  const dates = new Set<string>();
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const month = MONTHS.indexOf(match[2].toLowerCase()) + 1;
    if (month < 1) continue;
    dates.add(`${match[3]}-${pad2(month)}-${pad2(Number(match[1]))}`);
  }
  return [...dates].sort();
}

type OldRuleKind = 'application' | 'certificate';

const RULE_GROUP_DATE =
  /shall\s+take\s+effect(?:\s+at\s+\d{3,4}(?:\s*(?:GMT|BST))?)?\s+on\s+(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i;

function oldRuleKindForGroup(block: string): OldRuleKind | null {
  if (!/will be decided in accordance with the Immigration Rules in force on/i.test(block)) {
    return null;
  }
  const match = /In relation to those changes,([\s\S]*?)such applications will be decided/i.exec(block);
  if (!match) return null;
  const relation = match[1];
  const hasCertificate =
    /certificate\s+of\s+sponsorship[\s\S]*?\bissued\b[\s\S]*?\bbefore\b/i.test(relation);
  const hasApplication =
    /\bapplications?\b[\s\S]*?\b(?:has|have)\s+been\s+made\s+before\b/i.test(relation);
  if (hasCertificate && hasApplication) return null;
  if (hasCertificate) return 'certificate';
  if (hasApplication) return 'application';
  return null;
}

function extractOldRules(statementHtml: string | null | undefined): Record<string, OldRuleKind> {
  if (!statementHtml) return {};
  const headings = extractHeadings(statementHtml);
  let start = 0;
  let end = statementHtml.length;
  const implementationIndex = headings.findIndex(heading =>
    /^implementation\b/i.test(heading.text.trim())
  );
  if (implementationIndex >= 0) {
    const level = headings[implementationIndex].level;
    start = headings[implementationIndex].end;
    for (let index = implementationIndex + 1; index < headings.length; index += 1) {
      if (headings[index].level <= level) {
        end = headings[index].start;
        break;
      }
    }
  }
  const groups = new Map<string, { kind: OldRuleKind | null }>();
  for (const block of extractBlocks(statementHtml.slice(start, end))) {
    const dateMatch = RULE_GROUP_DATE.exec(block);
    if (!dateMatch) continue;
    const day = Number(dateMatch[1]);
    const month = MONTHS.indexOf(dateMatch[2].toLowerCase()) + 1;
    if (month < 1 || day < 1) continue;
    const date = `${dateMatch[3]}-${pad2(month)}-${pad2(day)}`;
    const kind = oldRuleKindForGroup(block);
    const existing = groups.get(date);
    if (!existing) {
      groups.set(date, { kind });
    } else if (existing.kind !== kind) {
      existing.kind = null;
    }
  }
  const oldRules: Record<string, OldRuleKind> = {};
  for (const [date, entry] of groups) {
    if (entry.kind) oldRules[date] = entry.kind;
  }
  return oldRules;
}

function memorandumUrlToAbsolute(memorandumUrl: string | null | undefined): string | null {
  if (!memorandumUrl) return null;
  if (memorandumUrl.startsWith('http://') || memorandumUrl.startsWith('https://')) {
    return memorandumUrl;
  }
  return `${GOVUK_BASE}${memorandumUrl.startsWith('/') ? '' : '/'}${memorandumUrl}`;
}

function makeUnit(
  doc: OfficialDoc,
  url: string,
  heading: string,
  text: string,
  startText: string,
  ruleDates: string[],
  minor?: boolean
): ChangeUnit {
  const unit: ChangeUnit = {
    key: `${doc.url}#${slugify(heading)}`,
    docUrl: doc.url,
    url,
    docTitle: doc.title,
    kind: doc.kind,
    published: doc.published,
    updatedAt: doc.updatedAt,
    heading,
    description: doc.description,
    text,
    startText,
    ruleDates,
  };
  if (minor) unit.minor = true;
  return unit;
}

export function splitRules(
  doc: OfficialDoc,
  memorandumUrl: string | null | undefined,
  memorandumHtml: string | null | undefined,
  statementHtml: string | null | undefined
): ChangeUnit[] {
  const memoHtml = memorandumHtml || '';
  const startText = memoHtml ? extractStartText(memoHtml, extractHeadings(memoHtml)) : '';
  const ruleDates = extractRuleDates(statementHtml);
  const oldRules = extractOldRules(statementHtml);
  const pageUrl = memorandumUrlToAbsolute(memorandumUrl) || doc.url;

  const headings = extractHeadings(memoHtml);
  const overviewItems = extractOverviewItems(memoHtml, headings);
  const section5Index = headings.findIndex(heading => {
    return (
      /(?:^|\D)5\.\s*Policy\s*Context/i.test(heading.text) ||
      /^Policy\s*Context/i.test(heading.text)
    );
  });

  if (!memorandumUrl || !memoHtml.trim() || overviewItems.length === 0 || section5Index < 0) {
    const body = cleanText(memoHtml || statementHtml || '');
    const text = [doc.description.trim(), body].filter(Boolean).join('\n\n');
    const unit = makeUnit(
      doc,
      pageUrl,
      doc.title,
      text,
      startText,
      ruleDates
    );
    if (Object.keys(oldRules).length > 0) unit.oldRules = { ...oldRules };
    return [unit];
  }

  let section6Index = -1;
  for (let i = section5Index + 1; i < headings.length; i += 1) {
    if (/(?:^|\D)6\.\s*Legislative/i.test(headings[i].text)) {
      section6Index = i;
      break;
    }
  }
  if (section6Index < 0) {
    for (let i = section5Index + 1; i < headings.length; i += 1) {
      if (/legislative\s+and\s+legal\s+context/i.test(headings[i].text)) {
        section6Index = i;
        break;
      }
    }
  }

  const sectionBodyEnd = section6Index >= 0 ? headings[section6Index].start : memoHtml.length;
  const bodyHeadings = headings.slice(
    section5Index + 1,
    section6Index >= 0 ? section6Index : headings.length
  );

  const minorIndex = findMinorHeadingIndex(bodyHeadings);
  const preMinor = minorIndex >= 0 ? bodyHeadings.slice(0, minorIndex) : bodyHeadings;

  const candidatePositions = preMinor
    .map((heading, index) => ({ heading, index }))
    .filter(entry => !isGenericSectionHeading(entry.heading.text))
    .map(entry => entry.index);

  const pairs: { item: number; position: number; score: number; shared: number }[] = [];
  for (let item = 0; item < overviewItems.length; item += 1) {
    for (const position of candidatePositions) {
      const sim = similarity(overviewItems[item], preMinor[position].text);
      if (sim.shared > 0) {
        pairs.push({ item, position, score: sim.score, shared: sim.shared });
      }
    }
  }
  pairs.sort(
    (a, b) =>
      b.score - a.score ||
      b.shared - a.shared ||
      a.item - b.item ||
      a.position - b.position
  );

  const itemToPosition = new Map<number, number>();
  const usedPositions = new Set<number>();
  for (const pair of pairs) {
    if (itemToPosition.has(pair.item) || usedPositions.has(pair.position)) continue;
    itemToPosition.set(pair.item, pair.position);
    usedPositions.add(pair.position);
  }

  for (let item = 0; item < overviewItems.length; item += 1) {
    if (itemToPosition.has(item)) continue;
    let bestPosition: number | null = null;
    let bestScore = -1;
    let bestShared = -1;
    for (const position of candidatePositions) {
      if (usedPositions.has(position)) continue;
      const sim = similarity(overviewItems[item], preMinor[position].text);
      if (sim.score > bestScore || (sim.score === bestScore && sim.shared > bestShared)) {
        bestScore = sim.score;
        bestShared = sim.shared;
        bestPosition = position;
      }
    }
    if (bestPosition === null) continue;
    itemToPosition.set(item, bestPosition);
    usedPositions.add(bestPosition);
  }

  const positionToItem = new Map<number, number>();
  for (const [item, position] of itemToPosition) {
    positionToItem.set(position, item);
  }

  const units: ChangeUnit[] = [];
  for (let position = 0; position < preMinor.length; position += 1) {
    if (!positionToItem.has(position)) continue;
    const heading = preMinor[position];
    let nextStart = minorIndex >= 0 ? bodyHeadings[minorIndex].start : sectionBodyEnd;
    for (let next = position + 1; next < preMinor.length; next += 1) {
      if (positionToItem.has(next)) {
        nextStart = preMinor[next].start;
        break;
      }
    }
    const bodyText = cleanText(memoHtml.slice(heading.end, nextStart));
    const text = bodyText ? `${heading.text}\n\n${bodyText}` : heading.text;
    units.push(
      makeUnit(doc, pageUrl, heading.text, text, startText, ruleDates)
    );
  }

  if (minorIndex >= 0) {
    const minorHeadingText = 'Other minor changes to the Immigration Rules';
    const subHeadings = bodyHeadings
      .slice(minorIndex + 1)
      .map(heading => heading.text)
      .filter(text => {
        if (/^other\s+drafting\s+changes$/i.test(text)) return false;
        if (/^other\s+minor\s+changes$/i.test(text)) return false;
        return text.length > 0;
      });
    units.push(
      makeUnit(
        doc,
        pageUrl,
        minorHeadingText,
        subHeadings.join('\n'),
        startText,
        ruleDates,
        true
      )
    );
  }

  if (Object.keys(oldRules).length > 0) {
    for (const unit of units) unit.oldRules = { ...oldRules };
  }
  return units;
}

export function splitBudget(doc: OfficialDoc, url: string, html: string): ChangeUnit[] {
  const units: ChangeUnit[] = [];
  for (const block of extractBlocks(html)) {
    const match = block.match(/^(.+?)\s+[\u2013-]\s+([\s\S]+)$/);
    if (!match) continue;
    const title = stripFootnotes(match[1]).trim();
    const rest = stripFootnotes(match[2]).trim();
    if (!title || !rest) continue;
    if (title.length > 120) continue;
    if (!/visa|immigration|migrant|migration/i.test(`${title} ${rest}`)) continue;
    const heading = title;
    const text = `${title} \u2013 ${rest}`;
    units.push(
      makeUnit(doc, url, heading, text, '', [])
    );
  }
  return units;
}

export function wholePage(doc: OfficialDoc, html: string): ChangeUnit[] {
  const body = cleanText(html);
  const text = [doc.description.trim(), body].filter(Boolean).join('\n\n');
  return [makeUnit(doc, doc.url, doc.title, text, '', [])];
}

function apiContentUrl(url: string): string {
  if (url.startsWith('http://') || url.startsWith('https://')) {
    if (!url.startsWith(`${GOVUK_BASE}/`)) throw new Error('Not a GOV.UK document URL');
    const path = url.slice(GOVUK_BASE.length).replace(/^\/+/, '').split(/[?#]/)[0];
    if (!path) throw new Error('GOV.UK document path is empty');
    return `${API_CONTENT_BASE}/${path}`;
  }
  const path = url.replace(/^\/+/, '').split(/[?#]/)[0];
  if (!path) throw new Error('GOV.UK document path is empty');
  return `${API_CONTENT_BASE}/${path}`;
}

interface ContentPage {
  body: string;
  attachments: Record<string, unknown>[];
  firstPublishedAt: string | null;
}

function firstPublishedDate(payload: Record<string, unknown>): string | null {
  const raw = payload.first_published_at;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (Number.isNaN(Date.parse(trimmed))) return null;
  return dateInLondon(trimmed);
}

function parseContentPayload(payload: unknown): ContentPage {
  if (!isRecord(payload) || !isRecord(payload.details)) {
    throw new Error('GOV.UK content response had an unexpected shape.');
  }
  const details = payload.details;
  return {
    body: typeof details.body === 'string' ? details.body : '',
    attachments: Array.isArray(details.attachments)
      ? details.attachments.filter(isRecord)
      : [],
    firstPublishedAt: firstPublishedDate(payload),
  };
}

function attachmentTitle(attachment: Record<string, unknown>): string {
  return typeof attachment.title === 'string' ? attachment.title.toLowerCase() : '';
}

function attachmentUrl(attachment: Record<string, unknown>): string | null {
  return typeof attachment.url === 'string' ? attachment.url : null;
}

function htmlAttachments(page: ContentPage): Record<string, unknown>[] {
  return page.attachments.filter(
    attachment => attachment.attachment_type === 'html' && attachmentUrl(attachment)
  );
}

async function fetchAttachmentBody(url: string): Promise<string> {
  const payload = await fetchJson(apiContentUrl(url));
  return parseContentPayload(payload).body;
}

function absoluteGovukUrl(url: string): string {
  if (url.startsWith('http://') || url.startsWith('https://')) return url;
  return `${GOVUK_BASE}${url.startsWith('/') ? '' : '/'}${url}`;
}

function firstPdfAttachmentUrl(page: ContentPage): string | null {
  for (const attachment of page.attachments) {
    const url = attachmentUrl(attachment);
    if (!url) continue;
    const absolute = absoluteGovukUrl(url);
    try {
      if (new URL(absolute).pathname.toLowerCase().endsWith('.pdf')) return absolute;
    } catch {
      continue;
    }
  }
  return null;
}

async function backupUnit(doc: OfficialDoc, page: ContentPage): Promise<ChangeUnit | null> {
  const target = firstPdfAttachmentUrl(page) ?? doc.url;
  const backup = await readPageText(target);
  if (!backup) return null;
  const body = backup.trim();
  if (!body) return null;
  const text = [doc.description.trim(), body].filter(Boolean).join('\n\n');
  return makeUnit(doc, doc.url, doc.title, text, '', []);
}

export async function fetchUnits(doc: OfficialDoc): Promise<ChangeUnit[]> {
  const pagePayload = await fetchJson(apiContentUrl(doc.url));
  const page = parseContentPayload(pagePayload);
  // A Statement of Changes can reach GOV.UK a day after it was laid, so its own listed date stays.
  const unitDoc =
    page.firstPublishedAt && doc.kind !== 'rules'
      ? { ...doc, published: page.firstPublishedAt }
      : doc;

  if (unitDoc.kind === 'rules') {
    const html = htmlAttachments(page);
    const statement = html.find(attachment => {
      const title = attachmentTitle(attachment);
      return title.includes('statement of changes') && !title.includes('memorandum');
    });
    const memorandum = html.find(attachment =>
      attachmentTitle(attachment).includes('explanatory memorandum')
    );

    const [statementHtml, memorandumHtml] = await Promise.all([
      statement && attachmentUrl(statement)
        ? fetchAttachmentBody(attachmentUrl(statement) as string)
        : Promise.resolve(''),
      memorandum && attachmentUrl(memorandum)
        ? fetchAttachmentBody(attachmentUrl(memorandum) as string)
        : Promise.resolve(''),
    ]);

    if (
      !cleanText(page.body) &&
      !cleanText(statementHtml) &&
      !cleanText(memorandumHtml)
    ) {
      const backup = await backupUnit(unitDoc, page);
      if (backup) return [backup];
      throw new Error('GOV.UK document had no body text');
    }

    const memorandumUrl = memorandum ? attachmentUrl(memorandum) : null;
    return splitRules(unitDoc, memorandumUrl, memorandumHtml, statementHtml);
  }

  if (unitDoc.kind === 'budget') {
    const html = htmlAttachments(page);
    const attachment = html.find(entry => attachmentTitle(entry).includes('budget'));
    if (attachment && attachmentUrl(attachment)) {
      const url = attachmentUrl(attachment) as string;
      const body = await fetchAttachmentBody(url);
      if (!cleanText(body)) {
        const backup = await backupUnit(unitDoc, page);
        if (backup) return [backup];
        throw new Error('GOV.UK document had no body text');
      }
      const absoluteUrl = absoluteGovukUrl(url);
      return splitBudget(unitDoc, absoluteUrl, body);
    }
    if (!cleanText(page.body)) {
      const backup = await backupUnit(unitDoc, page);
      if (backup) return [backup];
      throw new Error('GOV.UK document had no body text');
    }
    return splitBudget(unitDoc, unitDoc.url, page.body);
  }

  if (!cleanText(page.body)) {
    const backup = await backupUnit(unitDoc, page);
    if (backup) return [backup];
    throw new Error('GOV.UK document had no body text');
  }
  return wholePage(unitDoc, page.body);
}
