import { checkDraft, checkPoints, parseDraft } from './card.js';
import type { Draft } from './card.js';
import { checkerChain, writerChain } from './chains.js';
import { askModel, ModelError } from './models.js';
import type { ModelId } from './models.js';
import { officialStart } from './officialStart.js';
import { CHECK_PROMPT, DRAFT_PROMPT, OMIT_PROMPT } from './prompts.js';
import type { CardDate, ChangeUnit, Point } from './types.js';

export type Ask = typeof askModel;

const MAX_INPUT_CHARACTERS = 60_000;
const QUOTE_JOIN = /\[\s*(?:\.\.\.|\u2026)\s*\]/;

const POINT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'quote'],
  properties: {
    text: { type: 'string' },
    quote: { type: 'string' },
  },
};

const OMIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['missing'],
  properties: {
    missing: { type: 'array', items: POINT_SCHEMA },
  },
};

const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'what_changes', 'who_is_affected', 'dates', 'category'],
  properties: {
    headline: POINT_SCHEMA,
    what_changes: { type: 'array', items: POINT_SCHEMA },
    who_is_affected: { type: 'array', items: POINT_SCHEMA },
    dates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['date', 'event', 'kind', 'quote'],
        properties: {
          date: { type: 'string' },
          event: { type: 'string' },
          kind: { type: 'string', enum: ['starts', 'ends', 'other'] },
          quote: { type: 'string' },
        },
      },
    },
    category: { type: 'string', enum: ['Work', 'Student', 'Family', 'Asylum', 'General'] },
  },
};

const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['lines'],
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'group', 'conditions', 'status', 'verdict'],
        properties: {
          id: { type: 'string' },
          group: { type: 'string' },
          conditions: { type: 'string' },
          status: { type: 'string' },
          verdict: { type: 'string', enum: ['ok', 'bad'] },
        },
      },
    },
  },
};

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

function quoteParts(quote: string): string[] | null {
  if (typeof quote !== 'string') return null;
  const rawParts = quote.split(QUOTE_JOIN);
  if (rawParts.length > 2) return null;
  const parts: string[] = [];
  for (const raw of rawParts) {
    const part = normalise(raw);
    if (part.length < 15 || part.length > 320) return null;
    const lookedUp = part.replace(/[.,;:]$/, '');
    if (!lookedUp) return null;
    parts.push(lookedUp);
  }
  return parts;
}

function unitHoldsQuote(unit: ChangeUnit, parts: string[]): boolean {
  const sources = [normalise(unit.text), normalise(unit.startText)].filter(Boolean);
  return parts.every(part => sources.some(source => source.includes(part)));
}

function unitTouchesQuote(unit: ChangeUnit, parts: string[]): boolean {
  const sources = [normalise(unit.text), normalise(unit.startText)].filter(Boolean);
  return parts.some(part => sources.some(source => source.includes(part)));
}

function unitKeyForQuote(quote: string, units: ChangeUnit[]): string | undefined {
  const parts = quoteParts(quote);
  if (!parts) return undefined;
  for (let index = units.length - 1; index >= 0; index -= 1) {
    if (unitHoldsQuote(units[index], parts)) return units[index].key;
  }
  for (let index = units.length - 1; index >= 0; index -= 1) {
    if (unitTouchesQuote(units[index], parts)) return units[index].key;
  }
  return undefined;
}

function textBlock(units: ChangeUnit[]): string {
  return units
    .map(unit => {
      const start = unit.startText
        ? `\n\nWhen the changes in this document start:\n${unit.startText}`
        : '';
      return `<text title="${unit.heading}" published="${unit.published}" kind="${unit.kind}">\n${unit.text}${start}\n</text>`;
    })
    .join('\n\n');
}

type LineRef =
  | { type: 'headline'; id: string; text: string }
  | { type: 'what'; id: string; text: string; index: number }
  | { type: 'who'; id: string; text: string; index: number }
  | { type: 'date'; id: string; text: string; index: number };

function parseMissing(reply: unknown): Point[] | null {
  if (!isRecord(reply) || !Array.isArray(reply.missing)) return null;
  const points: Point[] = [];
  for (const raw of reply.missing) {
    if (!isRecord(raw) || typeof raw.text !== 'string' || typeof raw.quote !== 'string') {
      return null;
    }
    points.push({ text: raw.text, quote: raw.quote });
  }
  return points;
}

function parseCheckerVerdicts(
  reply: unknown,
  ids: string[]
): Map<string, 'ok' | 'bad'> | null {
  if (!isRecord(reply) || !Array.isArray(reply.lines)) return null;
  const expected = new Set(ids);
  const verdicts = new Map<string, 'ok' | 'bad'>();
  for (const raw of reply.lines) {
    if (!isRecord(raw)) return null;
    if (typeof raw.id !== 'string' || (raw.verdict !== 'ok' && raw.verdict !== 'bad')) {
      return null;
    }
    if (!expected.has(raw.id) || verdicts.has(raw.id)) return null;
    verdicts.set(raw.id, raw.verdict);
  }
  if (verdicts.size !== ids.length) return null;
  return verdicts;
}

async function fromWriter(
  writer: ModelId,
  units: ChangeUnit[],
  ask: Ask
): Promise<Draft | null> {
  const texts = textBlock(units);
  const newest = units[units.length - 1];
  const planOverRules =
    units.some(unit => unit.kind === 'rules') && newest.kind !== 'rules'
      ? '\n\nThe newest text is an announcement, not the rules. The headline and the first point say what the rules text changes and from when. Then say what was announced since, using the word "announced".'
      : '';
  const reply = await ask(writer, {
    system: DRAFT_PROMPT,
    user: `${texts}${planOverRules}`,
    schema: DRAFT_SCHEMA,
    effort: 'medium',
  });
  const parsed = parseDraft(reply);
  if (!parsed) return null;

  const sourceTexts: string[] = [];
  for (const unit of units) {
    sourceTexts.push(unit.text);
    if (unit.startText) sourceTexts.push(unit.startText);
  }
  const published = units[units.length - 1].published;
  const draft = checkDraft(parsed, sourceTexts, published);
  // The start section of a rules document covers every change in it, so only dates may be quoted from it.
  const bodyOnly = units.map(unit => ({ ...unit, startText: '' }));
  const fromBody = (point: Point): boolean => {
    const parts = quoteParts(point.quote);
    return parts !== null && bodyOnly.some(unit => unitTouchesQuote(unit, parts));
  };
  draft.whatChanges = draft.whatChanges.filter(fromBody);
  draft.whoIsAffected = draft.whoIsAffected.filter(fromBody);
  if (!fromBody(draft.headline)) draft.headline = { ...draft.headline, text: '' };
  const hadChanges = parsed.whatChanges.length > 0;
  if (hadChanges) {
    // The writer names what it left out: the checker must not check its own words.
    const omitCard = `<card>
headline: ${draft.headline.text}
points:
${draft.whatChanges.map(point => `- ${point.text}`).join('\n')}
people:
${draft.whoIsAffected.map(point => `- ${point.text}`).join('\n')}
dates:
${draft.dates.map(date => `- ${date.date} [${date.kind}]: ${date.event}`).join('\n')}
</card>`;
    const omissionReply = await ask(writer, {
      system: OMIT_PROMPT,
      user: `${texts}\n\n${omitCard}`,
      schema: OMIT_SCHEMA,
      effort: 'medium',
    });
    const missing = parseMissing(omissionReply);
    if (!missing) return null;
    const extra = checkPoints(missing, sourceTexts, 400, 4)
      .filter(fromBody)
      .filter(point => !draft.whatChanges.some(existing => existing.text === point.text));
    draft.whatChanges = [...draft.whatChanges, ...extra];
  }

  const keyedDates: CardDate[] = draft.dates.map(date => {
    const unitKey = unitKeyForQuote(date.quote, units);
    return unitKey ? { ...date, unitKey } : { ...date };
  });

  const officialDates = new Set<CardDate>();
  let dates = keyedDates;
  for (const unit of units) {
    const start = officialStart(unit);
    if (!start) continue;
    dates = dates.filter(
      date => !(date.kind === 'starts' && date.unitKey === unit.key)
    );
    dates = [...dates, start];
    officialDates.add(start);
  }

  const lines: LineRef[] = [];
  let nextId = 1;
  const addId = (): string => `l${nextId++}`;

  const headlineLine: LineRef = {
    type: 'headline',
    id: addId(),
    text: draft.headline.text,
  };
  lines.push(headlineLine);

  draft.whatChanges.forEach((point, index) => {
    lines.push({ type: 'what', id: addId(), text: point.text, index });
  });
  draft.whoIsAffected.forEach((point, index) => {
    lines.push({ type: 'who', id: addId(), text: point.text, index });
  });
  dates.forEach((date, index) => {
    if (officialDates.has(date)) return;
    lines.push({
      type: 'date',
      id: addId(),
      text: `${date.date} [${date.kind}]: ${date.event}`,
      index,
    });
  });

  const cardBlock = `<card>\n${lines
    .map(line => `${line.id}: ${line.text}`)
    .join('\n')}\n</card>`;
  const checkers = checkerChain().filter(checker => checker !== writer);
  if (checkers.length === 0) return null;

  let verdicts: Map<string, 'ok' | 'bad'> | null = null;
  // Kept so that a cap or rate limit on the last checker stops the run instead of counting as a bad card.
  let lastError: ModelError | null = null;
  for (const checker of checkers) {
    lastError = null;
    let checkerReply: unknown;
    try {
      checkerReply = await ask(checker, {
        system: CHECK_PROMPT,
        user: `${texts}\n\n${cardBlock}`,
        schema: CHECK_SCHEMA,
        effort: 'medium',
      });
    } catch (err) {
      if (!(err instanceof ModelError)) throw err;
      lastError = err;
      continue;
    }
    const parsedVerdicts = parseCheckerVerdicts(
      checkerReply,
      lines.map(line => line.id)
    );
    if (!parsedVerdicts) continue;
    verdicts = parsedVerdicts;
    break;
  }
  if (!verdicts && lastError) throw lastError;
  if (!verdicts) return null;

  const isOk = (line: LineRef): boolean => verdicts!.get(line.id) === 'ok';
  const headlineOk = isOk(headlineLine);
  const keptWhat = draft.whatChanges.filter((_, index) =>
    isOk(lines.find(line => line.type === 'what' && line.index === index) as LineRef)
  );
  if (hadChanges && keptWhat.length === 0) return null;
  if (!hadChanges && !headlineOk) return null;

  const keptWho: Point[] = draft.whoIsAffected.filter((_, index) =>
    isOk(lines.find(line => line.type === 'who' && line.index === index) as LineRef)
  );
  const keptDates = dates.filter((date, index) => {
    if (officialDates.has(date)) return true;
    const line = lines.find(entry => entry.type === 'date' && entry.index === index);
    return line ? isOk(line) : true;
  });

  return {
    headline: {
      text: headlineOk ? draft.headline.text : '',
      quote: draft.headline.quote,
    },
    whatChanges: keptWhat,
    whoIsAffected: keptWho,
    dates: keptDates,
    category: draft.category,
  };
}

export function writerReady(): boolean {
  const writers = writerChain();
  const checkers = checkerChain();
  return writers.some(writer => checkers.some(checker => checker !== writer));
}

export async function writeCard(
  units: ChangeUnit[],
  ask: Ask = askModel
): Promise<{ draft: Draft; writer: ModelId } | null> {
  if (!Array.isArray(units) || units.length === 0) return null;
  const total = units.reduce(
    (sum, unit) => sum + (unit.text?.length ?? 0) + (unit.startText?.length ?? 0),
    0
  );
  if (total > MAX_INPUT_CHARACTERS) return null;

  const chain = writerChain();
  for (let index = 0; index < chain.length; index += 1) {
    const writer = chain[index];
    try {
      const draft = await fromWriter(writer, units, ask);
      if (draft) return { draft, writer };
    } catch (err) {
      if (!(err instanceof ModelError)) throw err;
      if (writer === 'claude-sonnet-5-6' && index === chain.length - 1) throw err;
    }
  }
  return null;
}
