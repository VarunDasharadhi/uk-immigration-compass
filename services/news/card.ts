import type { NewsItem } from '../../types.js';
import type { CardDate, CardSource, Category, Point, StoredCard } from './types.js';

export interface Draft {
  headline: Point;
  whatChanges: Point[];
  whoIsAffected: Point[];
  dates: CardDate[];
  category: Category;
}

type Status = 'Active' | 'Laid' | 'Passed' | 'Proposed' | 'Discussion' | 'Unknown';

const CATEGORIES: Category[] = ['Work', 'Student', 'Family', 'Asylum', 'General'];

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const MONTHS = MONTH_NAMES.map(name => name.toLowerCase());

const NUMBER_WORDS: Record<string, string> = {
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
  thirteen: '13',
  fourteen: '14',
  fifteen: '15',
  sixteen: '16',
  seventeen: '17',
  eighteen: '18',
  nineteen: '19',
  twenty: '20',
  thirty: '30',
  forty: '40',
  fifty: '50',
  sixty: '60',
  seventy: '70',
  eighty: '80',
  ninety: '90',
};

const FORBIDDEN_WORDS = /\b(today|yesterday|tomorrow|recently)\b/i;
const DATE_EXCEPTION = /from today|immediate effect|can now|has revoked|reopen immediately/i;

const IMPACT_FALLBACK = 'See the official page for who this affects.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalise(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/\u00ad/g, '')
    .replace(/[\u00a0\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fixDashes(text: string): string {
  return text
    .replace(/\s*\u2014\s*/g, ', ')
    .replace(/\s*\u2013\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumbers(text: string): string[] {
  const replaced = text.replace(/\b[a-z]+\b/gi, word => NUMBER_WORDS[word.toLowerCase()] ?? word);
  const matches = replaced.match(/\d+(?:,\d+)*(?:\.\d+)?/g) ?? [];
  return matches.map(value => value.replace(/,/g, ''));
}

function monthsIn(text: string): string[] {
  const lower = text.toLowerCase();
  return MONTHS.filter(month => {
    if (!new RegExp(`\\b${month}\\b`).test(lower)) return false;
    if (month === 'may') return /(?:\bmay\s+\d|\d\w*\s+may\b)/.test(lower);
    return true;
  });
}

const QUOTE_JOIN = /\[\s*(?:\.\.\.|\u2026)\s*\]/;

function dropTrailingPunctuation(part: string): string {
  return part.replace(/[.,;:]$/, '');
}

function quoteParts(quote: string): string[] | null {
  if (typeof quote !== 'string') return null;
  const rawParts = quote.split(QUOTE_JOIN);
  if (rawParts.length > 2) return null;
  const parts: string[] = [];
  for (const raw of rawParts) {
    const normalised = normalise(raw);
    if (normalised.length < 15 || normalised.length > 320) return null;
    const lookedUp = dropTrailingPunctuation(normalised);
    if (!lookedUp) return null;
    parts.push(lookedUp);
  }
  return parts;
}

function validQuote(quote: string, sources: string[]): boolean {
  const parts = quoteParts(quote);
  if (!parts) return false;
  return parts.every(part => sources.some(source => source.includes(part)));
}

function checkPointText(text: string, quote: string, maxLength: number): string | null {
  if (typeof text !== 'string') return null;
  const cleaned = fixDashes(text);
  if (cleaned.length < 1 || cleaned.length > maxLength) return null;
  if (FORBIDDEN_WORDS.test(cleaned)) return null;
  const normalisedQuote = normalise(quote);
  const quoteNumbers = new Set(extractNumbers(normalisedQuote));
  for (const number of extractNumbers(cleaned)) {
    if (!quoteNumbers.has(number)) return null;
  }
  const quoteLower = normalisedQuote.toLowerCase();
  for (const month of monthsIn(cleaned)) {
    if (!new RegExp(`\\b${month}\\b`).test(quoteLower)) return null;
  }
  return cleaned;
}

function checkPoint(raw: Point, sources: string[], maxLength: number): Point | null {
  if (!raw || typeof raw.text !== 'string' || typeof raw.quote !== 'string') return null;
  if (!validQuote(raw.quote, sources)) return null;
  const text = checkPointText(raw.text, raw.quote, maxLength);
  if (text === null) return null;
  return { text, quote: raw.quote };
}

interface DateParts {
  year: number;
  month?: number;
  day?: number;
}

function daysInMonth(year: number, month: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return lengths[month - 1];
}

function parseDateValue(date: string): DateParts | null {
  if (typeof date !== 'string') return null;
  let match = /^(\d{4})$/.exec(date);
  if (match) {
    const year = Number(match[1]);
    return year >= 1 ? { year } : null;
  }
  match = /^(\d{4})-(\d{2})$/.exec(date);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year < 1 || month < 1 || month > 12) return null;
    return { year, month };
  }
  match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year < 1 || month < 1 || month > 12) return null;
    if (day < 1 || day > daysInMonth(year, month)) return null;
    return { year, month, day };
  }
  return null;
}

function isFullDate(date: string): boolean {
  const parsed = parseDateValue(date);
  return parsed !== null && parsed.day !== undefined;
}

function checkDateEntry(raw: CardDate, sources: string[], published: string): boolean {
  if (!raw || typeof raw !== 'object') return false;
  if (typeof raw.date !== 'string' || typeof raw.event !== 'string' || typeof raw.quote !== 'string') {
    return false;
  }
  if (raw.kind !== 'starts' && raw.kind !== 'ends' && raw.kind !== 'other') return false;
  if (raw.event.trim().length === 0) return false;
  const parts = parseDateValue(raw.date);
  if (!parts) return false;
  if (!validQuote(raw.quote, sources)) return false;
  const quote = normalise(raw.quote);
  const quoteValues = new Set(extractNumbers(quote).map(Number).filter(Number.isFinite));
  const exception = raw.date === published && DATE_EXCEPTION.test(quote);
  if (!exception) {
    if (!quoteValues.has(parts.year)) return false;
    if (parts.month !== undefined) {
      const monthName = MONTHS[parts.month - 1];
      if (!new RegExp(`\\b${monthName}\\b`).test(quote.toLowerCase())) return false;
    }
    if (parts.day !== undefined && !quoteValues.has(parts.day)) return false;
  }
  const quoteNumbers = new Set(extractNumbers(quote));
  for (const number of extractNumbers(raw.event)) {
    if (!quoteNumbers.has(number)) return false;
  }
  return true;
}

function parsePoint(raw: unknown): Point | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.text !== 'string' || typeof raw.quote !== 'string') return null;
  return { text: raw.text, quote: raw.quote };
}

function parseDateEntry(raw: unknown): CardDate | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.date !== 'string' || typeof raw.event !== 'string' || typeof raw.quote !== 'string') {
    return null;
  }
  if (raw.kind !== 'starts' && raw.kind !== 'ends' && raw.kind !== 'other') return null;
  if (raw.unitKey !== undefined && typeof raw.unitKey !== 'string') return null;
  const entry: CardDate = {
    date: raw.date,
    event: raw.event,
    kind: raw.kind,
    quote: raw.quote,
  };
  if (typeof raw.unitKey === 'string') entry.unitKey = raw.unitKey;
  return entry;
}

export function parseDraft(raw: unknown): Draft | null {
  if (!isRecord(raw)) return null;
  const headline = parsePoint(raw.headline);
  if (!headline) return null;
  if (!Array.isArray(raw.what_changes) || !Array.isArray(raw.who_is_affected) || !Array.isArray(raw.dates)) {
    return null;
  }
  if (typeof raw.category !== 'string' || !CATEGORIES.includes(raw.category as Category)) return null;
  const whatChanges = raw.what_changes
    .map(parsePoint)
    .filter((point): point is Point => point !== null);
  const whoIsAffected = raw.who_is_affected
    .map(parsePoint)
    .filter((point): point is Point => point !== null);
  const dates = raw.dates
    .map(parseDateEntry)
    .filter((entry): entry is CardDate => entry !== null);
  return {
    headline,
    whatChanges,
    whoIsAffected,
    dates,
    category: raw.category as Category,
  };
}

function normalisedSources(sourceTexts: string[]): string[] {
  return (Array.isArray(sourceTexts) ? sourceTexts : [])
    .filter((text): text is string => typeof text === 'string')
    .map(normalise);
}

export function checkPoints(
  points: Point[],
  sourceTexts: string[],
  maxLength: number,
  cap: number
): Point[] {
  const sources = normalisedSources(sourceTexts);
  const kept: Point[] = [];
  for (const raw of Array.isArray(points) ? points : []) {
    if (kept.length >= cap) break;
    const checked = checkPoint(raw, sources, maxLength);
    if (checked) kept.push(checked);
  }
  return kept;
}

export function checkDraft(draft: Draft, sourceTexts: string[], published: string): Draft {
  const sources = normalisedSources(sourceTexts);

  const dates: CardDate[] = [];
  for (const raw of Array.isArray(draft.dates) ? draft.dates : []) {
    if (dates.length >= 5) break;
    if (checkDateEntry(raw, sources, published)) dates.push({ ...raw });
  }

  const checkedHeadline = draft.headline ? checkPoint(draft.headline, sources, 110) : null;
  const headline: Point = checkedHeadline ?? {
    text: '',
    quote: draft.headline && typeof draft.headline.quote === 'string' ? draft.headline.quote : '',
  };

  return {
    headline,
    whatChanges: checkPoints(draft.whatChanges, sourceTexts, 400, 4),
    whoIsAffected: checkPoints(draft.whoIsAffected, sourceTexts, 400, 3),
    dates,
    category: draft.category,
  };
}

function dateArrived(date: string, today: string): boolean {
  const parsed = parseDateValue(date);
  const todayParts = parseDateValue(today);
  if (!parsed || !todayParts || todayParts.day === undefined || todayParts.month === undefined) {
    return false;
  }
  if (parsed.day !== undefined && parsed.month !== undefined) {
    return date <= today;
  }
  if (parsed.month !== undefined) {
    const todayMonth = `${todayParts.year}-${String(todayParts.month).padStart(2, '0')}`;
    const dateMonth = `${parsed.year}-${String(parsed.month).padStart(2, '0')}`;
    return todayMonth > dateMonth;
  }
  return todayParts.year > parsed.year;
}

const PLAN_SOURCE_KINDS: CardSource['kind'][] = ['budget', 'bill', 'consultation'];

function selectedStartsWithSource(
  sources: CardSource[],
  dates: CardDate[]
): { starts: CardDate[]; source?: CardSource } {
  const newest = sources[sources.length - 1];
  const anyKeyed = dates.some(date => typeof date.unitKey === 'string');
  const belongs = (date: CardDate, source: CardSource): boolean => {
    if (typeof date.unitKey === 'string') return date.unitKey === source.unitKey;
    return !anyKeyed && source === newest;
  };
  for (let index = sources.length - 1; index >= 0; index -= 1) {
    const source = sources[index];
    const starts = dates.filter(
      date =>
        date &&
        date.kind === 'starts' &&
        isFullDate(date.date) &&
        belongs(date, source)
    );
    if (starts.length > 0) return { starts, source };
  }
  return { starts: [] };
}

function newestOfKinds(sources: CardSource[], kinds: CardSource['kind'][]): CardSource | undefined {
  for (let index = sources.length - 1; index >= 0; index -= 1) {
    if (kinds.includes(sources[index].kind)) return sources[index];
  }
  return undefined;
}

const DONE_WORDS = /\b(has|have) (now )?(been )?(revoked|suspended|reopened|opened|removed|blocked|closed)\b|\b(is|are) (now )?(suspended|blocked|barred)\b/i;
const PLAN_WORDS = /\b(will|would|plans?|planned|propose[ds]?|announced|consult\w*|bill)\b/i;

// Rule changes are laid before Parliament, not voted through, and it can still
// reject them. Only an Act has passed.
function aheadStatus(source: CardSource | undefined): Status {
  return source?.kind === 'act' ? 'Passed' : 'Laid';
}

export function statusOf(card: StoredCard, today: string): Status {
  const sources = Array.isArray(card.sources) ? card.sources : [];
  const dates = Array.isArray(card.dates) ? card.dates : [];
  const { starts, source: startSource } = selectedStartsWithSource(sources, dates);
  const planStart = startSource !== undefined && PLAN_SOURCE_KINDS.includes(startSource.kind);
  const hasRulesOrAct = sources.some(source => source.kind === 'rules' || source.kind === 'act');

  if (planStart && starts.length > 0) {
    return 'Proposed';
  }
  if (starts.length > 0 && starts.some(date => dateArrived(date.date, today))) {
    return 'Active';
  }
  if (hasRulesOrAct && starts.length > 0) {
    const ownKind = startSource?.kind === 'rules' || startSource?.kind === 'act';
    return aheadStatus(ownKind ? startSource : newestOfKinds(sources, ['rules', 'act']));
  }
  if (hasRulesOrAct && starts.length === 0) {
    const source = newestOfKinds(sources, ['rules', 'act']);
    const ruleDates =
      source && Array.isArray(source.ruleDates)
        ? source.ruleDates.filter(date => parseDateValue(date) !== null)
        : [];
    if (ruleDates.length === 0) return 'Unknown';
    const arrived = ruleDates.map(date => dateArrived(date, today));
    if (arrived.every(Boolean)) return 'Active';
    if (arrived.every(value => !value)) return aheadStatus(source);
    return 'Unknown';
  }

  const whatChanges = Array.isArray(card.whatChanges) ? card.whatChanges : [];
  if (whatChanges.length === 0) {
    if (card.writer !== null) return 'Discussion';
    const newest = sources.length > 0 ? sources[sources.length - 1] : undefined;
    if (newest && newest.kind === 'statement') return 'Discussion';
    return 'Unknown';
  }
  // A news page can report a finished action, a plan, or neither.
  if (sources.every(source => source.kind === 'news')) {
    const words = whatChanges.map(point => point.text).join(' ');
    if (DONE_WORDS.test(words)) return 'Active';
    if (!PLAN_WORDS.test(words)) return 'Discussion';
  }
  return 'Proposed';
}

function formatLongDate(date: string): string {
  const parsed = parseDateValue(date);
  if (!parsed) return date;
  if (parsed.day !== undefined && parsed.month !== undefined) {
    return `${parsed.day} ${MONTH_NAMES[parsed.month - 1]} ${parsed.year}`;
  }
  if (parsed.month !== undefined) {
    return `${MONTH_NAMES[parsed.month - 1]} ${parsed.year}`;
  }
  return `${parsed.year}`;
}

function dateSortKey(date: string): string {
  const parsed = parseDateValue(date);
  if (!parsed) return '9999-99-99';
  if (parsed.day !== undefined && parsed.month !== undefined) {
    return `${parsed.year}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`;
  }
  if (parsed.month !== undefined) {
    return `${parsed.year}-${String(parsed.month).padStart(2, '0')}-00`;
  }
  return `${parsed.year}-00-00`;
}

function earliestDate(dates: string[]): string | undefined {
  let best: string | undefined;
  let bestKey = '';
  for (const date of dates) {
    if (!parseDateValue(date)) continue;
    const key = dateSortKey(date);
    if (best === undefined || key < bestKey) {
      best = date;
      bestKey = key;
    }
  }
  return best;
}

function capitaliseFirst(event: string): string {
  const trimmed = event.replace(/\s+/g, ' ').trim();
  if (!trimmed) return trimmed;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function cleanEvent(event: string): string {
  return capitaliseFirst(event.replace(/[;:]/g, ''));
}

function sourceTimelineEvent(source: CardSource): string {
  if (source.kind === 'rules') {
    const hc = /\bHC\s*(\d+)\b/i.exec(source.title);
    return hc ? `Laid before Parliament (HC ${hc[1]})` : 'Laid before Parliament';
  }
  if (source.kind === 'budget') {
    const fromTitle = /\bBudget[:\s]+(\d{4})\b/i.exec(source.title);
    const parsed = parseDateValue(source.published);
    const year = fromTitle ? fromTitle[1] : parsed ? String(parsed.year) : '';
    return year ? `Announced in Budget ${year}` : 'Announced in Budget';
  }
  return 'Published on GOV.UK';
}

function buildTimeline(sources: CardSource[], dates: CardDate[]): string {
  const entries: { key: string; dateLabel: string; event: string }[] = [];
  for (const source of sources) {
    entries.push({
      key: dateSortKey(source.published),
      dateLabel: formatLongDate(source.published),
      event: cleanEvent(sourceTimelineEvent(source)),
    });
  }
  for (const date of dates) {
    entries.push({
      key: dateSortKey(date.date),
      dateLabel: formatLongDate(date.date),
      event: cleanEvent(date.event),
    });
  }
  entries.sort((left, right) => left.key.localeCompare(right.key));
  const seen = new Set<string>();
  const unique: { dateLabel: string; event: string }[] = [];
  for (const entry of entries) {
    const key = `${entry.key}\u0000${entry.dateLabel}\u0000${entry.event}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ dateLabel: entry.dateLabel, event: entry.event });
  }
  return unique.map(entry => `${entry.dateLabel}: ${entry.event}`).join('; ');
}

function oldRulesSentence(kind: 'application' | 'certificate', date: string): string {
  if (kind === 'certificate') {
    return `Applications with a certificate of sponsorship issued before ${formatLongDate(date)} are decided under the old rules.`;
  }
  return `Applications made before ${formatLongDate(date)} are decided under the old rules.`;
}

function addAfterFirstSentence(base: string, sentence: string): string {
  const end = base.indexOf('. ');
  if (end >= 0) return `${base.slice(0, end + 1)} ${sentence}${base.slice(end + 1)}`;
  return `${base} ${sentence}`;
}

function buildNextSteps(
  sources: CardSource[],
  dates: CardDate[],
  starts: CardDate[],
  status: Status,
  today: string
): string {
  const { source: startSource } = selectedStartsWithSource(sources, dates);
  const planStart = startSource !== undefined && PLAN_SOURCE_KINDS.includes(startSource.kind);
  const earliestStart = earliestDate(starts.map(date => date.date));
  let base: string;
  let oldRuleKind: 'application' | 'certificate' | undefined;
  let oldRuleDate: string | undefined;
  if (earliestStart && startSource?.oldRules?.[earliestStart]) {
    oldRuleKind = startSource.oldRules[earliestStart];
    oldRuleDate = earliestStart;
  }
  if (earliestStart && planStart) {
    base = `Planned to apply from ${formatLongDate(earliestStart)}. The law is not in place on the official page yet.`;
  } else if (earliestStart) {
    base = dateArrived(earliestStart, today)
      ? `In force since ${formatLongDate(earliestStart)}.`
      : `Starts on ${formatLongDate(earliestStart)}.`;
  } else if (status === 'Proposed') {
    const partialStarts = dates
      .filter(
        date =>
          date &&
          date.kind === 'starts' &&
          parseDateValue(date.date) !== null &&
          !isFullDate(date.date)
      )
      .map(date => date.date);
    const earliestPartial = earliestDate(partialStarts);
    base =
      earliestPartial && !dateArrived(earliestPartial, today)
        ? `Planned for ${formatLongDate(earliestPartial)}. No exact start date on the official page yet.`
        : 'No start date on the official page yet.';
  } else {
    const ruleSource = newestOfKinds(sources, ['rules', 'act']);
    const ruleDates =
      ruleSource && Array.isArray(ruleSource.ruleDates)
        ? ruleSource.ruleDates.filter(date => parseDateValue(date) !== null)
        : [];
    if (ruleDates.length > 0) {
      const sorted = [...new Set(ruleDates)].sort((left, right) =>
        dateSortKey(left).localeCompare(dateSortKey(right))
      );
      const first = sorted[0];
      const last = sorted[sorted.length - 1];
      if (sorted.length === 1 && ruleSource?.oldRules?.[first]) {
        oldRuleKind = ruleSource.oldRules[first];
        oldRuleDate = first;
      }
      if (dateArrived(last, today)) {
        base =
          sorted.length === 1
            ? `In force since ${formatLongDate(first)}.`
            : `In force. The changes started on various dates from ${formatLongDate(first)} to ${formatLongDate(last)}.`;
      } else {
        base = `Starts on various dates from ${formatLongDate(first)} to ${formatLongDate(last)}; see the official page.`;
      }
    } else {
      base = 'See the official page for dates.';
    }
  }

  if (oldRuleKind && oldRuleDate) {
    base = addAfterFirstSentence(base, oldRulesSentence(oldRuleKind, oldRuleDate));
  }

  const endsAhead = dates
    .filter(date => date && date.kind === 'ends' && parseDateValue(date.date) !== null && !dateArrived(date.date, today))
    .sort((left, right) => dateSortKey(left.date).localeCompare(dateSortKey(right.date)));
  for (const end of endsAhead) {
    const eventText = capitaliseFirst(end.event).replace(/\.+$/g, '').trim();
    base += eventText
      ? ` Ends ${formatLongDate(end.date)}: ${eventText}.`
      : ` Ends ${formatLongDate(end.date)}.`;
  }
  return base;
}

export function toNewsItem(card: StoredCard, today: string): NewsItem {
  const sources = Array.isArray(card.sources) ? card.sources : [];
  const dates = Array.isArray(card.dates) ? card.dates : [];
  const whatChanges = Array.isArray(card.whatChanges) ? card.whatChanges : [];
  const whoIsAffected = Array.isArray(card.whoIsAffected) ? card.whoIsAffected : [];
  const newestSource = sources.length > 0 ? sources[sources.length - 1] : undefined;
  const status = statusOf(card, today);
  const startSelection = selectedStartsWithSource(sources, dates);
  const starts = startSelection.starts;
  const planStart =
    startSelection.source !== undefined &&
    PLAN_SOURCE_KINDS.includes(startSelection.source.kind);
  const earliestStart = earliestDate(starts.map(date => date.date));
  const date = earliestStart
    ? `${planStart ? 'Planned from' : 'Effective'} ${formatLongDate(earliestStart)}`
    : newestSource
      ? `Published ${formatLongDate(newestSource.published)}`
      : '';

  const summary = whatChanges.length > 0
    ? whatChanges.slice(0, 2).map(point => point.text).join(' ')
    : card.officialText;
  const details = whatChanges.length > 0
    ? whatChanges.map(point => point.text).join(' ')
    : card.officialText;
  const impact = whoIsAffected.length > 0
    ? whoIsAffected.map(point => point.text).join(' ')
    : IMPACT_FALLBACK;

  const preferred = sources.filter(
    source => source.kind === 'rules' || source.kind === 'act' || source.kind === 'budget'
  );
  const sourceUrl = preferred.length > 0
    ? preferred[preferred.length - 1].url
    : newestSource
      ? newestSource.url
      : '';

  const seenUrls = new Set<string>();
  const officialSources: { title: string; url: string }[] = [];
  for (const source of sources) {
    if (seenUrls.has(source.url)) continue;
    seenUrls.add(source.url);
    officialSources.push({ title: source.title, url: source.url });
  }

  const parsedDate = newestSource ? Date.parse(newestSource.published) : 0;

  return {
    id: card.id,
    title: card.title,
    status,
    date,
    parsedDate: Number.isFinite(parsedDate) ? parsedDate : 0,
    category: card.category,
    summary,
    details,
    impact,
    nextSteps: buildNextSteps(sources, dates, starts, status, today),
    timeline: buildTimeline(sources, dates),
    searchKeywords: card.title,
    sourceUrl,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    aiWritten: card.writer !== null,
    pointCount: whatChanges.length,
    officialSources,
  };
}
