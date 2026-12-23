import type { CardDate, ChangeUnit } from './types.js';

const MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

const FULL_DATE =
  /\b(\d{1,2})(?:st|nd|rd|th)?\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi;

const TEXT_TRIGGER =
  /\b(will come into force on|will come into effect on|will take effect on|will apply to applications submitted on or after)\b/i;
const TODAY_TRIGGER = /\bfrom today\b|with immediate effect/i;

const IGNORED_WORDS = new Set([
  'changes',
  'change',
  'appendix',
  'rules',
  'route',
  'relating',
  'visa',
  'scheme',
]);

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function monthLength(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function fullDates(text: string): string[] {
  const dates: string[] = [];
  FULL_DATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FULL_DATE.exec(text))) {
    const day = Number(match[1]);
    const month = MONTHS[match[2].toLowerCase()];
    const year = Number(match[3]);
    if (!month || day < 1 || day > monthLength(year, month)) continue;
    dates.push(`${year}-${pad2(month)}-${pad2(day)}`);
  }
  return dates;
}

function cleanSentence(sentence: string): string {
  return sentence
    .replace(/\s+/g, ' ')
    .replace(/^\d+(?:\.\d+)*\s+/, '')
    .trim();
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(cleanSentence)
    .filter(Boolean);
}

function splitClauses(sentence: string): string[] {
  const marked = sentence
    .replace(/,\s*and\s+/gi, '\n')
    .replace(/,\s*(?=the\s+changes\b)/gi, '\n')
    .replace(/\s+and\s+(?=the\s+[^.]*?\bchanges\b)/gi, '\n');
  return marked
    .split('\n')
    .map(part => part.trim())
    .filter(Boolean);
}

function words(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[a-z]+/g) || [];
  const result = new Set<string>();
  for (const token of tokens) {
    if (token.length < 4 || IGNORED_WORDS.has(token)) continue;
    result.add(token);
  }
  return result;
}

function sharedCount(left: Set<string>, right: Set<string>): number {
  let count = 0;
  for (const word of left) {
    if (right.has(word)) count += 1;
  }
  return count;
}

function fromRules(unit: ChangeUnit): CardDate | null {
  for (const sentence of splitSentences(unit.text)) {
    if (!TEXT_TRIGGER.test(sentence)) continue;
    const [date] = fullDates(sentence);
    if (!date) continue;
    return {
      date,
      event: 'Change starts',
      kind: 'starts',
      quote: sentence,
      unitKey: unit.key,
    };
  }

  const headingWords = words(unit.heading);
  let best: { date: string; quote: string; score: number } | null = null;
  let allOther: { date: string; quote: string } | null = null;

  for (const sentence of splitSentences(unit.startText)) {
    for (const clause of splitClauses(sentence)) {
      if (/various\s+dates/i.test(clause)) continue;
      const dates = fullDates(clause);
      if (dates.length === 0) continue;
      const score = sharedCount(headingWords, words(clause));
      if (score >= 2 && (best === null || score > best.score)) {
        best = { date: dates[0], quote: sentence, score };
      }
      if (
        allOther === null &&
        /^all\s+other\s+changes\b/i.test(clause) &&
        dates.length === 1
      ) {
        allOther = { date: dates[0], quote: sentence };
      }
    }
  }

  const chosen = best ?? allOther;
  if (!chosen) return null;
  return {
    date: chosen.date,
    event: 'Change starts',
    kind: 'starts',
    quote: chosen.quote,
    unitKey: unit.key,
  };
}

function paragraphsOf(text: string): string[] {
  const blocks = text
    .split(/\n\s*\n/)
    .map(block => block.trim())
    .filter(Boolean);
  if (blocks.length > 1) return blocks;
  return text
    .split(/\n+/)
    .map(block => block.trim())
    .filter(Boolean);
}

function sentenceWithDateTrigger(text: string): string | null {
  for (const sentence of splitSentences(text)) {
    if (TODAY_TRIGGER.test(sentence)) return sentence;
  }
  return null;
}

function fromNews(unit: ChangeUnit): CardDate | null {
  if (unit.kind !== 'news') return null;
  const descriptionQuote = sentenceWithDateTrigger(unit.description);
  const quote =
    descriptionQuote ??
    paragraphsOf(unit.text)
      .slice(0, 2)
      .map(paragraph => sentenceWithDateTrigger(paragraph))
      .find((sentence): sentence is string => sentence !== null) ??
    null;
  if (!quote) return null;
  return {
    date: unit.published,
    event: 'Change starts',
    kind: 'starts',
    quote,
    unitKey: unit.key,
  };
}

export function officialStart(unit: ChangeUnit): CardDate | null {
  if (unit.kind === 'rules') return fromRules(unit);
  if (unit.kind === 'news') return fromNews(unit);
  return null;
}
