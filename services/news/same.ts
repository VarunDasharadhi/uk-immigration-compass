import { checkerChain } from './chains.js';
import { askModel, ModelError } from './models.js';
import type { ModelId } from './models.js';
import type { Ask } from './write.js';
import { SAME_PROMPT } from './prompts.js';
import type { ChangeUnit, StoredCard } from './types.js';

const SAME_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['same_as', 'reason'],
  properties: {
    same_as: { type: 'string' },
    reason: { type: 'string' },
  },
};

const STOP_WORDS = new Set([
  'about', 'after', 'again', 'against', 'all', 'also', 'and', 'any', 'are', 'because',
  'been', 'before', 'being', 'between', 'both', 'but', 'can', 'could', 'did', 'does',
  'doing', 'done', 'during', 'each', 'every', 'for', 'from', 'further', 'had', 'has',
  'have', 'having', 'her', 'here', 'hers', 'him', 'his', 'how', 'into', 'its', 'itself',
  'just', 'more', 'most', 'must', 'new', 'not', 'now', 'only', 'other', 'our', 'ours',
  'out', 'over', 'own', 'same', 'should', 'some', 'such', 'than', 'that', 'the', 'their',
  'theirs', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'through', 'too',
  'under', 'until', 'very', 'was', 'were', 'what', 'when', 'where', 'which', 'while',
  'who', 'whom', 'whose', 'will', 'with', 'would', 'you', 'your', 'yours',
  'change', 'changes', 'changed', 'immigration', 'rule', 'rules', 'statement', 'statements',
  'government', 'govuk', 'publications', 'published', 'update', 'updates', 'appendix',
  'visa', 'visas', 'route', 'routes',
]);

function stemWord(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) {
    return word.slice(0, -1);
  }
  return word;
}

function distinctiveWords(text: string): Set<string> {
  const lower = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const tokens = lower.match(/[a-z]{4,}/g) || [];
  const result = new Set<string>();
  for (const token of tokens) {
    if (STOP_WORDS.has(token)) continue;
    result.add(stemWord(token));
  }
  return result;
}

function sharedWords(left: Set<string>, right: Set<string>): number {
  let count = 0;
  for (const word of left) {
    if (right.has(word)) count += 1;
  }
  return count;
}

function fromSameDocument(card: StoredCard, docUrl: string): boolean {
  if (!Array.isArray(card.sources)) return false;
  return card.sources.some(source => {
    if (!source || typeof source.unitKey !== 'string') return false;
    return source.unitKey === docUrl || source.unitKey.startsWith(`${docUrl}#`);
  });
}

export function candidatesFor(
  unit: ChangeUnit,
  cards: StoredCard[],
  max = 20
): StoredCard[] {
  const list = Array.isArray(cards) ? cards : [];
  const filtered =
    unit.kind === 'rules'
      ? list.filter(card => !fromSameDocument(card, unit.docUrl))
      : list;
  const unitWords = distinctiveWords(
    `${unit.heading} ${unit.description} ${unit.text.slice(0, 600)}`
  );
  const ranked: { card: StoredCard; shared: number; order: number }[] = [];
  filtered.forEach((card, order) => {
    const points = Array.isArray(card.whatChanges)
      ? card.whatChanges.map(point => point?.text ?? '').join(' ')
      : '';
    const titles = Array.isArray(card.sources)
      ? card.sources.map(source => source?.title ?? '').join(' ')
      : '';
    const cardWords = distinctiveWords(`${card.title} ${points} ${titles}`);
    const shared = sharedWords(unitWords, cardWords);
    if (shared > 0) ranked.push({ card, shared, order });
  });
  ranked.sort((left, right) => right.shared - left.shared || left.order - right.order);
  return ranked.slice(0, Math.max(0, max)).map(entry => entry.card);
}

function cleanInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function startDateOf(card: StoredCard): string {
  const dates = Array.isArray(card.dates) ? card.dates : [];
  const starts = dates
    .filter(date => date && date.kind === 'starts' && typeof date.date === 'string')
    .map(date => date.date)
    .sort();
  if (starts.length > 0) return starts[0];
  const sources = Array.isArray(card.sources) ? card.sources : [];
  const newest = sources[sources.length - 1];
  const ruleDates =
    newest && Array.isArray(newest.ruleDates)
      ? newest.ruleDates.filter(date => typeof date === 'string').sort()
      : [];
  return ruleDates[0] ?? 'unknown';
}

function cardLine(card: StoredCard): string {
  const firstPoint =
    Array.isArray(card.whatChanges) && card.whatChanges.length > 0
      ? card.whatChanges[0]?.text
      : undefined;
  const summary =
    typeof firstPoint === 'string' && firstPoint.trim()
      ? firstPoint
      : (card.officialText ?? '').slice(0, 200);
  return [
    card.id,
    cleanInline(card.title ?? ''),
    cleanInline(summary),
    `starts ${startDateOf(card)}`,
  ].join(' | ');
}

function sameUser(unit: ChangeUnit, cards: StoredCard[]): string {
  const text = `<text title="${unit.heading}" published="${unit.published}">\n${unit.text.slice(0, 2500)}\n</text>`;
  const cardLines = cards.map(cardLine).join('\n');
  return `${text}\n\n<cards>\n${cardLines}\n</cards>`;
}

function sameAsOf(reply: unknown): string | null {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return null;
  const value = (reply as { same_as?: unknown }).same_as;
  return typeof value === 'string' ? value : null;
}

function replyFor(
  ask: Ask,
  model: ModelId,
  user: string
): Promise<unknown | null> {
  return ask(model, {
    system: SAME_PROMPT,
    user,
    schema: SAME_SCHEMA,
    effort: 'low',
  });
}

function sameStory(unit: ChangeUnit, card: StoredCard): boolean {
  if (unit.kind !== 'news') return false;
  const words = distinctiveWords(unit.heading);
  return card.sources.some(source => {
    if (source.kind !== 'news') return false;
    const gap = Math.abs(Date.parse(source.published) - Date.parse(unit.published));
    if (!(gap <= 3 * 86_400_000)) return false;
    const other = distinctiveWords(source.title);
    const shared = sharedWords(words, other);
    return shared >= 4 && shared / Math.max(words.size, other.size) >= 0.6;
  });
}

export async function findSame(
  unit: ChangeUnit,
  cards: StoredCard[],
  ask: Ask = askModel
): Promise<
  | { result: 'same'; cardId: string }
  | { result: 'new' }
  | { result: 'unsure' }
> {
  const candidates = candidatesFor(unit, cards);
  if (candidates.length === 0) return { result: 'new' };
  // Two news pages of the same days with nearly the same title are one story; no model needed.
  const twin = candidates.find(card => sameStory(unit, card));
  if (twin) return { result: 'same', cardId: twin.id };

  const chain = checkerChain();
  if (ask === askModel && chain.length === 0) {
    throw new ModelError('fatal', 'fatal: missing API key');
  }

  const user = sameUser(unit, candidates);
  let answeredIndex = -1;
  let answeredModel: ModelId | null = null;
  let firstReply: unknown = null;

  for (let index = 0; index < chain.length; index += 1) {
    const model = chain[index];
    let reply: unknown;
    try {
      reply = await replyFor(ask, model, user);
    } catch (err) {
      if (!(err instanceof ModelError)) throw err;
      if (index === chain.length - 1) throw err;
      continue;
    }
    if (sameAsOf(reply) === null) continue;
    answeredIndex = index;
    answeredModel = model;
    firstReply = reply;
    break;
  }

  if (answeredModel === null) return { result: 'unsure' };
  const named = sameAsOf(firstReply);
  if (named === null) return { result: 'unsure' };
  if (named === 'none') return { result: 'new' };

  const index = candidates.findIndex(card => card.id === named);
  if (index < 0) return { result: 'unsure' };

  const subset = [candidates[index], ...candidates.slice(index + 1, index + 3)];
  const confirmers: { model: ModelId; index: number }[] = [];
  for (let next = answeredIndex + 1; next < chain.length; next += 1) {
    if (chain[next] !== answeredModel) {
      confirmers.push({ model: chain[next], index: next });
    }
  }
  if (confirmers.length === 0) {
    confirmers.push({ model: answeredModel, index: answeredIndex });
  }

  const confirmUser = sameUser(unit, subset);
  let confirmed: string | null = null;
  for (const confirmer of confirmers) {
    let reply: unknown;
    try {
      reply = await replyFor(ask, confirmer.model, confirmUser);
    } catch (err) {
      if (!(err instanceof ModelError)) throw err;
      if (confirmer.index === chain.length - 1) throw err;
      continue;
    }
    const value = sameAsOf(reply);
    if (value === null) continue;
    confirmed = value;
    break;
  }

  if (confirmed === null) return { result: 'unsure' };
  if (confirmed !== named) return { result: 'unsure' };
  return { result: 'same', cardId: named };
}
