import { createHash } from 'node:crypto';
import * as cache from '../cache.js';
import { resetBackupReadCount } from './backup.js';
import { normalizeCategory } from '../../utils/newsParsing.js';
import type { Draft } from './card.js';
import { checkerChain, writerChain } from './chains.js';
import { officialStart } from './officialStart.js';
import { ModelError, askModel } from './models.js';
import type { AskRequest, ModelId, NeuronBudget } from './models.js';
import { findSame as defaultFindSame } from './same.js';
import { fetchUnits as defaultFetchUnits, listDocuments as defaultListDocuments } from './sources.js';
import { loadStore, saveStore } from './store.js';
import type {
  CardSource,
  CardStore,
  ChangeUnit,
  NewsState,
  OfficialDoc,
  StoredCard,
  UnitState,
} from './types.js';
import { writeCard as defaultWriteCard, writerReady as defaultWriterReady } from './write.js';

// Each write is now up to two Claude Sonnet calls (draft and omission),
// so 60 writes is at most 120 calls.
export const MONTHLY_WRITE_CAP = 60;
export const MONTHLY_CHECK_CAP = 600;
export const NEWS_DEADLINE_MS = 200_000;
export const DAILY_NEURON_CAP = 6000;
const COUNTER_TTL_SECONDS = 40 * 24 * 60 * 60;
const NEURON_TTL_SECONDS = 3 * 24 * 60 * 60;
const MAX_WRITE_ATTEMPTS = 3;
const MAX_HELD_ATTEMPTS = 5;
const RUN_LOCK_KEY = 'news:run-lock';
const RUN_LOCK_SECONDS = 300;
const MODEL_CALL_DEADLINE_MS = 285_000;
const MODEL_CALL_MAX_TIMEOUT_MS = 60_000;
const MODEL_CALL_MIN_LEFT_MS = 15_000;

class TimeBudgetError extends Error {
  readonly kind = 'time-budget';
  constructor() {
    super('time-budget');
    this.name = 'TimeBudgetError';
  }
}

interface NeuronCounter {
  incrby(key: string, amount: number): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
}

export function createRedisNeuronBudget(
  redis: NeuronCounter,
  key: string,
  limit: number
): NeuronBudget {
  return {
    async reserve(neurons: number): Promise<boolean> {
      const amount = Math.max(0, Math.ceil(neurons));
      if (amount === 0) return true;
      let added = false;
      try {
        const next = Number(await redis.incrby(key, amount));
        added = true;
        if (next === amount) {
          await redis.expire(key, NEURON_TTL_SECONDS);
        }
        if (next > limit) {
          await redis.incrby(key, -amount);
          added = false;
          return false;
        }
        return true;
      } catch (err) {
        console.error('[NewsRun] Neuron counter failed:', err);
        if (added) {
          try {
            await redis.incrby(key, -amount);
          } catch (undoErr) {
            console.error('[NewsRun] Neuron counter undo failed:', undoErr);
          }
        }
        return false;
      }
    },
    async settle(reserved: number, used: number): Promise<void> {
      const reservedAmount = Math.max(0, Math.ceil(reserved));
      const usedAmount = Math.max(0, Math.ceil(used));
      const delta = usedAmount - reservedAmount;
      if (delta === 0) return;
      await redis.incrby(key, delta);
    },
  };
}

export interface RunCounts {
  added: number;
  merged: number;
  written: number;
  held: number;
  skipped: string | null;
}

export interface WriteOutcome {
  draft: Draft;
  writer: ModelId | string;
}

export interface ProcessDeps {
  listDocuments: (options: { since: string }) => Promise<OfficialDoc[]>;
  fetchUnits: (doc: OfficialDoc) => Promise<ChangeUnit[]>;
  writeCard: (units: ChangeUnit[]) => Promise<WriteOutcome | null>;
  findSame: (
    unit: ChangeUnit,
    cards: StoredCard[]
  ) => Promise<{ result: 'same'; cardId: string } | { result: 'new' } | { result: 'unsure' }>;
  writerReady: () => boolean;
  now: () => Date;
}

export interface Budget {
  deadlineMs: number;
  maxUnits: number;
  beforeWriting?: () => Promise<boolean>;
}

export interface ProcessOptions {
  since: string;
  store: CardStore;
  state: NewsState;
  save: (store: CardStore, state: NewsState) => Promise<void> | void;
  deps: ProcessDeps;
  budget: Budget;
}

interface TriggerUnit {
  key: string;
  updatedAt: string;
  textHash: string;
}

type WriteAttempt =
  | { kind: 'written' }
  | { kind: 'retry' }
  | { kind: 'stop'; skipped: string; retryAfterMs?: number };

let lastRetryAfterMs: number | undefined;

export function consumeRateLimitRetryAfterMs(): number | undefined {
  const value = lastRetryAfterMs;
  lastRetryAfterMs = undefined;
  return value;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function unitTextHash(unit: ChangeUnit): string {
  return sha256(`${unit.text}${unit.startText}`);
}

export function cardIdFor(unitKey: string): string {
  return `gov-${sha256(unitKey).slice(0, 12)}`;
}

export function sinceDate(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const target = new Date(Date.UTC(year, month - 12, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(day, lastDay)))
    .toISOString()
    .slice(0, 10);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type FailureKind = ModelError['kind'] | 'time-budget';

function modelErrorKind(err: unknown): FailureKind | null {
  if (err instanceof ModelError) return err.kind;
  if (isRecord(err) && typeof err.kind === 'string') {
    const kind = err.kind;
    if (
      kind === 'rate-limit' ||
      kind === 'fatal' ||
      kind === 'temporary' ||
      kind === 'cap' ||
      kind === 'time-budget'
    ) {
      return kind;
    }
  }
  return null;
}

function retryAfterOf(err: unknown): number | undefined {
  if (err instanceof ModelError) return err.retryAfterMs;
  if (isRecord(err) && typeof err.retryAfterMs === 'number') return err.retryAfterMs;
  return undefined;
}

function sortSources(sources: CardSource[]): CardSource[] {
  return sources
    .map((source, index) => ({ source, index }))
    .sort((left, right) => {
      const byDate = String(left.source.published || '').localeCompare(
        String(right.source.published || '')
      );
      if (byDate !== 0) return byDate;
      const leftRules = left.source.kind === 'rules' ? 1 : 0;
      const rightRules = right.source.kind === 'rules' ? 1 : 0;
      if (leftRules !== rightRules) return leftRules - rightRules;
      return left.index - right.index;
    })
    .map(entry => entry.source);
}

function oldRulesOf(source: CardSource | ChangeUnit): Record<string, 'application' | 'certificate'> | undefined {
  if (!source.oldRules) return undefined;
  const keys = Object.keys(source.oldRules);
  return keys.length > 0 ? { ...source.oldRules } : undefined;
}

function sourceFromUnit(unit: ChangeUnit): CardSource {
  const source: CardSource = {
    unitKey: unit.key,
    url: unit.url,
    title: unit.docTitle,
    kind: unit.kind,
    published: unit.published,
    ruleDates: Array.isArray(unit.ruleDates) ? unit.ruleDates : [],
  };
  const oldRules = oldRulesOf(unit);
  if (oldRules) source.oldRules = oldRules;
  return source;
}

function updateSource(source: CardSource, unit: ChangeUnit): CardSource {
  const updated: CardSource = {
    ...source,
    url: unit.url,
    title: unit.docTitle,
    kind: unit.kind,
    published: unit.published,
    ruleDates: Array.isArray(unit.ruleDates) ? unit.ruleDates : source.ruleDates,
  };
  const oldRules = oldRulesOf(unit) ?? oldRulesOf(source);
  if (oldRules) {
    updated.oldRules = oldRules;
  } else {
    delete updated.oldRules;
  }
  return updated;
}

function docUrlFromUnitKey(unitKey: string): string {
  const index = unitKey.indexOf('#');
  return index >= 0 ? unitKey.slice(0, index) : unitKey;
}

function docForSource(source: CardSource, state: NewsState): OfficialDoc {
  const url = docUrlFromUnitKey(source.unitKey);
  const doc: OfficialDoc = {
    url,
    title: source.title,
    description: '',
    kind: source.kind,
    published: source.published,
    updatedAt: state.docs[url] ?? source.published,
  };
  return doc;
}

function firstParagraphAfterHeading(unit: ChangeUnit): string {
  const heading = unit.heading.trim();
  let paragraphs = unit.text
    .split(/\n\s*\n/)
    .map(part => part.trim())
    .filter(Boolean);
  if (paragraphs.length > 0 && paragraphs[0] === heading) {
    paragraphs = paragraphs.slice(1);
  }
  const first = paragraphs.find(part => part !== heading) ?? '';
  return first.replace(/^\d+(?:\.\d+)*[.)]?\s+/, '').trim();
}

function firstParagraph(unit: ChangeUnit): string {
  const paragraphs = unit.text
    .split(/\n\s*\n/)
    .map(part => part.trim())
    .filter(Boolean);
  return paragraphs[0] ?? '';
}

function officialTextFor(unit: ChangeUnit): string {
  if (unit.kind === 'rules') return firstParagraphAfterHeading(unit);
  const description = typeof unit.description === 'string' ? unit.description.trim() : '';
  return description || firstParagraph(unit);
}

function minorTitle(unit: ChangeUnit): string {
  const match = /\b(?:HC|CP)\s*\d+\b/i.exec(unit.docTitle || '');
  const [year, month, day] = unit.published.split('-').map(Number);
  const laid = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  return `Smaller rule changes of ${laid} (${match ? match[0] : unit.docTitle})`;
}

function minorOfficialText(unit: ChangeUnit): string {
  const lines = unit.text
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean);
  return `This document also makes these smaller changes: ${lines.join('; ')}`;
}

function makeCard(unit: ChangeUnit, nowIso: string): StoredCard {
  const start = officialStart(unit);
  if (unit.minor) {
    return {
      id: cardIdFor(unit.key),
      title: minorTitle(unit),
      category: 'General',
      whatChanges: [],
      whoIsAffected: [],
      dates: start ? [start] : [],
      sources: [sourceFromUnit(unit)],
      officialText: minorOfficialText(unit),
      officialOnly: true,
      writer: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }
  return {
    id: cardIdFor(unit.key),
    title: unit.heading,
    category: normalizeCategory(`${unit.heading} ${unit.docTitle}`),
    whatChanges: [],
    whoIsAffected: [],
    dates: start ? [start] : [],
    sources: [sourceFromUnit(unit)],
    officialText: officialTextFor(unit),
    writer: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

function newestPublished(card: StoredCard): string {
  let newest = '';
  for (const source of card.sources) {
    const published = String(source?.published || '');
    if (published > newest) newest = published;
  }
  return newest;
}

function dateOnOrAfter(value: string, since: string): boolean {
  const date = typeof value === 'string' ? value.trim() : '';
  if (!date) return false;
  if (/^\d{4}$/.test(date)) return `${date}-12-31` >= since;
  if (/^\d{4}-\d{2}$/.test(date)) {
    const [year, month] = date.split('-').map(Number);
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return (
      `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}` >=
      since
    );
  }
  return date >= since;
}

function cardStillInWindow(card: StoredCard, since: string): boolean {
  if (newestPublished(card) >= since) return true;
  for (const date of Array.isArray(card.dates) ? card.dates : []) {
    if (date && dateOnOrAfter(date.date, since)) return true;
  }
  for (const source of Array.isArray(card.sources) ? card.sources : []) {
    const ruleDates = Array.isArray(source?.ruleDates) ? source.ruleDates : [];
    for (const date of ruleDates) {
      if (dateOnOrAfter(date, since)) return true;
    }
  }
  return false;
}

function unitStartDate(unit: ChangeUnit): string | null {
  const start = officialStart(unit);
  if (start) return start.date;
  const dates = Array.isArray(unit.ruleDates)
    ? unit.ruleDates.filter(date => typeof date === 'string' && date)
    : [];
  if (dates.length === 0) return null;
  return dates.reduce((newest, date) => (date > newest ? date : newest));
}

function unitsInWindow(doc: OfficialDoc, units: ChangeUnit[], since: string): ChangeUnit[] {
  if (doc.kind !== 'rules' || doc.published >= since) return units;
  return units.filter(unit => {
    const start = unitStartDate(unit);
    return start !== null && start >= since;
  });
}

const MONTH_NUMBER: Record<string, string> = {
  january: '01',
  february: '02',
  march: '03',
  april: '04',
  may: '05',
  june: '06',
  july: '07',
  august: '08',
  september: '09',
  october: '10',
  november: '11',
  december: '12',
};

const TEXT_DATE =
  /\b(\d{4})-(\d{2})(?:-(\d{2}))?\b|\b(\d{1,2})(?:st|nd|rd|th)?\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b|\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b|\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/gi;

function textHasDateInWindow(text: string, since: string): boolean {
  TEXT_DATE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEXT_DATE.exec(text))) {
    let date: string | null = null;
    if (match[1] && match[2]) {
      const month = Number(match[2]);
      if (month >= 1 && month <= 12) {
        date = match[3] ? `${match[1]}-${match[2]}-${match[3]}` : `${match[1]}-${match[2]}`;
      }
    } else if (match[4] && match[5] && match[6]) {
      const month = MONTH_NUMBER[match[5].toLowerCase()];
      if (month) date = `${match[6]}-${month}-${match[4].padStart(2, '0')}`;
    } else if (match[7] && match[8] && match[9]) {
      const month = MONTH_NUMBER[match[7].toLowerCase()];
      if (month) date = `${match[9]}-${month}-${match[8].padStart(2, '0')}`;
    } else if (match[10] && match[11]) {
      const month = MONTH_NUMBER[match[10].toLowerCase()];
      if (month) date = `${match[11]}-${month}`;
    }
    if (date && dateOnOrAfter(date, since)) return true;
  }
  return false;
}

function unitHasDateInWindow(unit: ChangeUnit, since: string): boolean {
  const start = officialStart(unit);
  if (start && dateOnOrAfter(start.date, since)) return true;
  if (Array.isArray(unit.ruleDates) && unit.ruleDates.some(date => dateOnOrAfter(date, since))) {
    return true;
  }
  return textHasDateInWindow(unit.text, since) || textHasDateInWindow(unit.startText, since);
}

function compareCardsNewestFirst(left: StoredCard, right: StoredCard): number {
  const leftDate = newestPublished(left);
  const rightDate = newestPublished(right);
  if (leftDate !== rightDate) return rightDate.localeCompare(leftDate);
  const newestOf = (card: StoredCard): CardSource | undefined => {
    let found: CardSource | undefined;
    for (const source of card.sources) {
      if (!found || String(source.published || '') >= String(found.published || '')) {
        found = source;
      }
    }
    return found;
  };
  const leftKind = newestOf(left)?.kind === 'rules' ? 1 : 0;
  const rightKind = newestOf(right)?.kind === 'rules' ? 1 : 0;
  return rightKind - leftKind;
}

function mergeSource(card: StoredCard, unit: ChangeUnit): boolean {
  const existingIndex = card.sources.findIndex(source => source.unitKey === unit.key);
  if (existingIndex >= 0) {
    card.sources[existingIndex] = updateSource(card.sources[existingIndex], unit);
    card.sources = sortSources(card.sources);
    return false;
  }
  card.sources = sortSources([...card.sources, sourceFromUnit(unit)]);
  return true;
}

function applyDraft(card: StoredCard, outcome: WriteOutcome, units: ChangeUnit[], nowIso: string): void {
  card.whatChanges = outcome.draft.whatChanges;
  card.whoIsAffected = outcome.draft.whoIsAffected;
  card.dates = outcome.draft.dates;
  card.category = outcome.draft.category;
  card.writer = outcome.writer;
  delete card.needsWriting;

  const headline = outcome.draft.headline?.text?.trim() ?? '';
  const hasAuthoritative = card.sources.some(
    source => source.kind === 'rules' || source.kind === 'act' || source.kind === 'budget'
  );
  if (card.keepTitle) {
    // A card for a whole Bill keeps its name, whatever the newest page about it is called.
  } else if (hasAuthoritative && headline) {
    card.title = headline;
  } else {
    for (let index = card.sources.length - 1; index >= 0; index -= 1) {
      const unit = units.find(candidate => candidate.key === card.sources[index].unitKey);
      if (unit && typeof unit.heading === 'string' && unit.heading.trim()) {
        card.title = unit.heading.trim();
        break;
      }
    }
  }
  card.updatedAt = nowIso;
}

function markUnitsDone(
  state: NewsState,
  card: StoredCard,
  units: ChangeUnit[],
  trigger: TriggerUnit
): void {
  for (const unit of units) {
    const existing = state.units[unit.key];
    if (existing) {
      state.units[unit.key] = {
        ...existing,
        state: 'done',
        cardId: card.id,
        textHash: unitTextHash(unit),
        updatedAt: unit.updatedAt || existing.updatedAt,
      };
    }
  }
  const existing = state.units[trigger.key];
  state.units[trigger.key] = {
    updatedAt: trigger.updatedAt,
    state: 'done',
    cardId: card.id,
    attempts: existing?.attempts ?? 0,
    textHash: trigger.textHash,
  };
}

function setUnitOfficialOnly(
  state: NewsState,
  trigger: TriggerUnit,
  card: StoredCard,
  attempts: number
): void {
  state.units[trigger.key] = {
    updatedAt: trigger.updatedAt,
    state: 'official-only',
    cardId: card.id,
    attempts,
    textHash: trigger.textHash,
  };
}

function heldUnitState(
  state: NewsState,
  trigger: TriggerUnit,
  doc: OfficialDoc | null,
  existingCardId: string | null,
  today: string
): number {
  const previous = state.units[trigger.key]?.attempts ?? 0;
  const attempts = previous + 1;
  state.units[trigger.key] = {
    updatedAt: trigger.updatedAt || doc?.updatedAt || '',
    state: 'held',
    cardId: existingCardId,
    attempts,
    textHash: trigger.textHash,
    lastTried: today,
  };
  if (attempts === MAX_HELD_ATTEMPTS) {
    console.log(`[NewsRun] Held unit given up: ${trigger.key}`);
  }
  return attempts;
}

function isOfficialOnlyCandidate(card: StoredCard): boolean {
  if (card.officialOnly) return false;
  return card.writer === null || card.needsWriting === true;
}

function cardAttempts(state: NewsState, card: StoredCard): number {
  const newest = card.sources[card.sources.length - 1];
  if (newest) {
    const direct = state.units[newest.unitKey];
    if (direct) return direct.attempts ?? 0;
  }
  let max = 0;
  for (const entry of Object.values(state.units)) {
    if (entry.cardId === card.id && (entry.attempts ?? 0) > max) {
      max = entry.attempts ?? 0;
    }
  }
  return max;
}

function triggerForCard(card: StoredCard, units: ChangeUnit[]): TriggerUnit | null {
  const newest = card.sources[card.sources.length - 1];
  const unit =
    (newest && units.find(candidate => candidate.key === newest.unitKey)) ||
    units[units.length - 1];
  if (!unit) return null;
  return {
    key: unit.key,
    updatedAt: unit.updatedAt,
    textHash: unitTextHash(unit),
  };
}

export async function processDocuments(options: ProcessOptions): Promise<RunCounts> {
  const { store, state, save, deps, budget, since } = options;
  const counts: RunCounts = { added: 0, merged: 0, written: 0, held: 0, skipped: null };
  const attemptedCards = new Set<string>();
  lastRetryAfterMs = undefined;
  const startedAt = deps.now().getTime();
  let unitsWorked = 0;

  const elapsed = (): number => deps.now().getTime() - startedAt;
  const timeUp = (): boolean => elapsed() >= budget.deadlineMs;
  const unitsUp = (): boolean => unitsWorked >= budget.maxUnits;

  async function persist(): Promise<boolean> {
    try {
      await save(store, state);
      return true;
    } catch (err) {
      console.error('[NewsRun] Save failed:', err);
      return false;
    }
  }

  async function fetchCardUnits(
    card: StoredCard,
    currentUnit: ChangeUnit | undefined
  ): Promise<ChangeUnit[] | null> {
    const fetched = new Map<string, ChangeUnit[]>();
    const ordered: ChangeUnit[] = [];
    for (const source of card.sources) {
      if (currentUnit && source.unitKey === currentUnit.key) {
        ordered.push(currentUnit);
        continue;
      }
      const docUrl = docUrlFromUnitKey(source.unitKey);
      if (currentUnit && docUrl === currentUnit.docUrl && source.unitKey === currentUnit.key) {
        ordered.push(currentUnit);
        continue;
      }
      let units = fetched.get(docUrl);
      if (!units) {
        try {
          const sourceDoc = docForSource(source, state);
          units = unitsInWindow(sourceDoc, await deps.fetchUnits(sourceDoc), since);
        } catch (err) {
          console.error('[NewsRun] Source fetch failed:', err);
          return null;
        }
        fetched.set(docUrl, units);
      }
      const match = units.find(unit => unit.key === source.unitKey);
      if (match) ordered.push(match);
    }
    return ordered;
  }

  async function attemptWrite(
    card: StoredCard,
    units: ChangeUnit[],
    trigger: TriggerUnit,
    hadText: boolean,
    gotNewer: boolean
  ): Promise<WriteAttempt> {
    // The official page only names these changes, so there is nothing for a model to explain.
    if (card.officialOnly) {
      const unit = units.find(candidate => candidate.key === trigger.key);
      if (unit) card.officialText = minorOfficialText(unit);
      card.updatedAt = deps.now().toISOString();
      markUnitsDone(state, card, units, trigger);
      return { kind: 'written' };
    }

    const failCleanly = (attempts: number): void => {
      setUnitOfficialOnly(state, trigger, card, attempts);
      if (hadText && gotNewer) card.needsWriting = true;
    };

    if (!deps.writerReady()) {
      failCleanly(state.units[trigger.key]?.attempts ?? 0);
      return { kind: 'retry' };
    }

    let allowed = true;
    if (budget.beforeWriting) {
      try {
        allowed = await budget.beforeWriting();
      } catch (err) {
        if (modelErrorKind(err) === 'time-budget') {
          if (hadText && gotNewer) card.needsWriting = true;
          return { kind: 'stop', skipped: 'time-budget' };
        }
        console.error('[NewsRun] beforeWriting failed:', err);
        allowed = false;
      }
    }
    if (!allowed) {
      failCleanly(state.units[trigger.key]?.attempts ?? 0);
      return { kind: 'stop', skipped: 'cap' };
    }

    let outcome: WriteOutcome | null;
    try {
      outcome = await deps.writeCard(units);
    } catch (err) {
      const kind = modelErrorKind(err);
      if (kind === 'time-budget') {
        if (hadText && gotNewer) card.needsWriting = true;
        return { kind: 'stop', skipped: 'time-budget' };
      }
      if (kind === 'rate-limit') {
        lastRetryAfterMs = retryAfterOf(err);
        failCleanly(state.units[trigger.key]?.attempts ?? 0);
        return { kind: 'stop', skipped: 'rate-limit' };
      }
      if (kind === 'cap') {
        failCleanly(state.units[trigger.key]?.attempts ?? 0);
        return { kind: 'stop', skipped: 'cap' };
      }
      if (kind === 'temporary') {
        setUnitOfficialOnly(state, trigger, card, state.units[trigger.key]?.attempts ?? 0);
        if (hadText && gotNewer) card.needsWriting = true;
        return { kind: 'retry' };
      }
      console.error('[NewsRun] Writer failed:', err);
      setUnitOfficialOnly(state, trigger, card, state.units[trigger.key]?.attempts ?? 0);
      if (hadText && gotNewer) card.needsWriting = true;
      return { kind: 'stop', skipped: 'writer-error' };
    }

    if (!outcome) {
      const attempts = Math.min(
        MAX_WRITE_ATTEMPTS,
        (state.units[trigger.key]?.attempts ?? 0) + 1
      );
      failCleanly(attempts);
      return { kind: 'retry' };
    }

    const nowIso = deps.now().toISOString();
    applyDraft(card, outcome, units, nowIso);
    markUnitsDone(state, card, units, trigger);
    counts.written += 1;
    return { kind: 'written' };
  }

  let documents: OfficialDoc[];
  try {
    documents = await deps.listDocuments({ since });
  } catch (err) {
    console.error('[NewsRun] GOV.UK list failed:', err);
    return { ...counts, skipped: 'govuk-error' };
  }

  store.checkedAt = deps.now().toISOString();
  let saved = false;
  const orderedDocs = [...documents].sort((left, right) =>
    String(left.published || '').localeCompare(String(right.published || ''))
  );

  const finish = async (skipped: string | null): Promise<RunCounts> => {
    store.cards = store.cards.filter(card => cardStillInWindow(card, since));
    if (!(await persist())) {
      return { ...counts, skipped: 'storage-error' };
    }
    return { ...counts, skipped };
  };

  for (const doc of orderedDocs) {
    if (counts.skipped) break;
    if (timeUp()) {
      counts.skipped = 'time-budget';
      break;
    }
    if (unitsUp()) {
      counts.skipped = 'max-units';
      break;
    }

    const prefix = `${doc.url}#`;
    const hasHeld = Object.entries(state.units).some(
      ([key, entry]) => key.startsWith(prefix) && entry.state === 'held'
    );
    if (state.docs[doc.url] === doc.updatedAt && !hasHeld) continue;

    let units: ChangeUnit[];
    try {
      units = await deps.fetchUnits(doc);
    } catch (err) {
      console.error(`[NewsRun] Failed to read ${doc.url}:`, err);
      counts.held += 1;
      continue;
    }

    units = unitsInWindow(doc, units, since);

    let stopDoc = false;
    for (const unit of units) {
      if (timeUp()) {
        counts.skipped = 'time-budget';
        stopDoc = true;
        break;
      }
      if (unitsUp()) {
        counts.skipped = 'max-units';
        stopDoc = true;
        break;
      }

      let existing = state.units[unit.key];
      const textHash = unitTextHash(unit);
      if (
        existing &&
        existing.textHash === textHash &&
        (existing.state === 'done' || existing.state === 'official-only')
      ) {
        unitsWorked += 1;
        if (!(await persist())) return { ...counts, skipped: 'storage-error' };
        saved = true;
        continue;
      }

      const trigger: TriggerUnit = {
        key: unit.key,
        updatedAt: unit.updatedAt || doc.updatedAt,
        textHash,
      };
      const todayUtc = deps.now().toISOString().slice(0, 10);
      if (existing && existing.state === 'held') {
        const changed =
          existing.textHash !== textHash || existing.updatedAt !== trigger.updatedAt;
        if (changed) {
          const reset: UnitState = { ...existing, attempts: 0 };
          delete reset.lastTried;
          state.units[unit.key] = reset;
          existing = reset;
        } else {
          if ((existing.attempts ?? 0) >= MAX_HELD_ATTEMPTS) continue;
          if (existing.lastTried === todayUtc) continue;
        }
      }
      const textChanged = Boolean(existing && existing.textHash !== textHash);

      let knownCard =
        existing && existing.textHash !== textHash && existing.cardId
          ? store.cards.find(card => card.id === existing.cardId)
          : undefined;
      if (!knownCard) {
        const id = cardIdFor(unit.key);
        knownCard = store.cards.find(
          card =>
            card.id === id ||
            (Array.isArray(card.sources) &&
              card.sources.some(source => source.unitKey === unit.key))
        );
      }

      if (
        !knownCard &&
        unit.kind !== 'rules' &&
        unit.published < since &&
        !unitHasDateInWindow(unit, since)
      ) {
        unitsWorked += 1;
        continue;
      }

      if (knownCard) {
        if (
          !textChanged &&
          (knownCard.writer !== null ||
            knownCard.officialOnly ||
            knownCard.whatChanges.length > 0)
        ) {
          mergeSource(knownCard, unit);
          markUnitsDone(state, knownCard, [unit], trigger);
          unitsWorked += 1;
          if (!(await persist())) return { ...counts, skipped: 'storage-error' };
          saved = true;
          continue;
        }
        mergeSource(knownCard, unit);
        const unitsForCard = await fetchCardUnits(knownCard, unit);
        if (unitsForCard && unitsForCard.length > 0) {
          const hadText = knownCard.whatChanges.length > 0 || knownCard.writer !== null;
          attemptedCards.add(knownCard.id);
          const attempt = await attemptWrite(knownCard, unitsForCard, trigger, hadText, true);
          if (attempt.kind === 'stop') {
            if (!(await persist())) return { ...counts, skipped: 'storage-error' };
            saved = true;
            counts.skipped = attempt.skipped;
            stopDoc = true;
            break;
          }
        } else {
          setUnitOfficialOnly(state, trigger, knownCard, existing?.attempts ?? 0);
          if (knownCard.whatChanges.length > 0 || knownCard.writer !== null) {
            knownCard.needsWriting = true;
          }
        }
      } else if (unit.minor) {
        const nowIso = deps.now().toISOString();
        const card = makeCard(unit, nowIso);
        const duplicate = store.cards.find(candidate => candidate.id === card.id);
        const target = duplicate ?? card;
        if (duplicate) {
          mergeSource(duplicate, unit);
        } else {
          store.cards.push(card);
          counts.added += 1;
        }
        attemptedCards.add(target.id);
        const attempt = await attemptWrite(target, [unit], trigger, false, false);
        if (attempt.kind === 'stop') {
          if (!(await persist())) return { ...counts, skipped: 'storage-error' };
          saved = true;
          counts.skipped = attempt.skipped;
          stopDoc = true;
          break;
        }
      } else {
        let sameResult:
          | { result: 'same'; cardId: string }
          | { result: 'new' }
          | { result: 'unsure' };
        try {
          sameResult = await deps.findSame(unit, store.cards);
        } catch (err) {
          const kind = modelErrorKind(err);
          if (kind === 'time-budget') {
            if (!(await persist())) return { ...counts, skipped: 'storage-error' };
            saved = true;
            counts.skipped = 'time-budget';
            stopDoc = true;
            break;
          }
          if (kind === 'temporary') {
            heldUnitState(state, trigger, doc, existing?.cardId ?? null, todayUtc);
            counts.held += 1;
            unitsWorked += 1;
            if (!(await persist())) return { ...counts, skipped: 'storage-error' };
            saved = true;
            continue;
          }
          if (kind === 'rate-limit') {
            lastRetryAfterMs = retryAfterOf(err);
            if (!(await persist())) return { ...counts, skipped: 'storage-error' };
            saved = true;
            counts.skipped = 'rate-limit';
            stopDoc = true;
            break;
          }
          if (kind === 'cap') {
            if (!(await persist())) return { ...counts, skipped: 'storage-error' };
            saved = true;
            counts.skipped = 'cap';
            stopDoc = true;
            break;
          }
          console.error('[NewsRun] Compare failed:', err);
          if (!(await persist())) return { ...counts, skipped: 'storage-error' };
          saved = true;
          counts.skipped = 'compare-error';
          stopDoc = true;
          break;
        }

        if (sameResult.result === 'unsure') {
          heldUnitState(state, trigger, doc, existing?.cardId ?? null, todayUtc);
          counts.held += 1;
          unitsWorked += 1;
          if (!(await persist())) return { ...counts, skipped: 'storage-error' };
          saved = true;
          continue;
        }

        if (state.units[unit.key]) {
          const reset: UnitState = { ...state.units[unit.key], attempts: 0 };
          delete reset.lastTried;
          state.units[unit.key] = reset;
        }

        if (sameResult.result === 'same') {
          const card = store.cards.find(candidate => candidate.id === sameResult.cardId);
          if (card) {
            const addedSource = mergeSource(card, unit);
            if (addedSource) counts.merged += 1;
            const unitsForCard = await fetchCardUnits(card, unit);
            if (unitsForCard && unitsForCard.length > 0) {
              const hadText = card.whatChanges.length > 0 || card.writer !== null;
              attemptedCards.add(card.id);
              const attempt = await attemptWrite(card, unitsForCard, trigger, hadText, true);
              if (attempt.kind === 'stop') {
                if (!(await persist())) return { ...counts, skipped: 'storage-error' };
                saved = true;
                counts.skipped = attempt.skipped;
                stopDoc = true;
                break;
              }
            } else {
              setUnitOfficialOnly(state, trigger, card, existing?.attempts ?? 0);
              if (card.whatChanges.length > 0 || card.writer !== null) {
                card.needsWriting = true;
              }
            }
          } else {
            const nowIso = deps.now().toISOString();
            const card = makeCard(unit, nowIso);
            store.cards.push(card);
            counts.added += 1;
            attemptedCards.add(card.id);
            const attempt = await attemptWrite(card, [unit], trigger, false, false);
            if (attempt.kind === 'stop') {
              if (!(await persist())) return { ...counts, skipped: 'storage-error' };
              saved = true;
              counts.skipped = attempt.skipped;
              stopDoc = true;
              break;
            }
          }
        } else {
          const nowIso = deps.now().toISOString();
          const card = makeCard(unit, nowIso);
          store.cards.push(card);
          counts.added += 1;
          attemptedCards.add(card.id);
          const attempt = await attemptWrite(card, [unit], trigger, false, false);
          if (attempt.kind === 'stop') {
            if (!(await persist())) return { ...counts, skipped: 'storage-error' };
            saved = true;
            counts.skipped = attempt.skipped;
            stopDoc = true;
            break;
          }
        }
      }

      unitsWorked += 1;
      if (!(await persist())) return { ...counts, skipped: 'storage-error' };
      saved = true;
    }

    if (!stopDoc) {
      const anyHeld = Object.entries(state.units).some(
        ([key, entry]) => key.startsWith(prefix) && entry.state === 'held'
      );
      if (!anyHeld) {
        state.docs[doc.url] = doc.updatedAt;
      }
    }
    if (counts.skipped) break;
  }

  if (!counts.skipped && deps.writerReady()) {
    const candidates = [...store.cards]
      .filter(card => !attemptedCards.has(card.id))
      .filter(isOfficialOnlyCandidate)
      .filter(card => cardAttempts(state, card) < MAX_WRITE_ATTEMPTS)
      .sort(compareCardsNewestFirst);

    for (const card of candidates) {
      if (timeUp()) {
        counts.skipped = 'time-budget';
        break;
      }
      if (unitsUp()) {
        counts.skipped = 'max-units';
        break;
      }
      const units = await fetchCardUnits(card, undefined);
      if (!units || units.length === 0) continue;
      const trigger = triggerForCard(card, units);
      if (!trigger) continue;
      const hadText = card.whatChanges.length > 0 || card.writer !== null;
      const gotNewer = card.needsWriting === true;
      attemptedCards.add(card.id);
      const attempt = await attemptWrite(card, units, trigger, hadText, gotNewer);
      unitsWorked += 1;
      if (!(await persist())) return { ...counts, skipped: 'storage-error' };
      saved = true;
      if (attempt.kind === 'stop') {
        counts.skipped = attempt.skipped;
        break;
      }
    }
  }

  if (!saved) {
    const result = await finish(counts.skipped);
    return result;
  }
  return finish(counts.skipped);
}

export interface RunNewsOptions {
  startedAt?: Date | number | string;
}

function startedAtMsOf(value: Date | number | string | undefined): number {
  if (value === undefined) return Date.now();
  const ms =
    value instanceof Date
      ? value.getTime()
      : typeof value === 'number'
        ? value
        : Date.parse(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

export async function runNews(options: RunNewsOptions = {}): Promise<RunCounts> {
  resetBackupReadCount();
  const empty = (skipped: string | null): RunCounts => ({
    added: 0,
    merged: 0,
    written: 0,
    held: 0,
    skipped,
  });

  if (process.env.VERCEL_ENV === 'preview') return empty('preview');

  const redis = cache.getRedisClient();
  if (!redis) return empty('no-redis');
  if (writerChain().length === 0 && checkerChain().length === 0) return empty('no-key');

  const startedAtMs = startedAtMsOf(options.startedAt);
  let tookLock = false;
  try {
    let acquired: unknown;
    try {
      acquired = await redis.set(RUN_LOCK_KEY, '1', { nx: true, ex: RUN_LOCK_SECONDS });
    } catch (err) {
      console.error('[NewsRun] Lock failed:', err);
      return empty('storage-error');
    }
    if (!acquired) return empty('locked');
    tookLock = true;

    let loaded;
    try {
      loaded = await loadStore();
    } catch (err) {
      console.error('[NewsRun] Store load failed:', err);
      return empty('storage-error');
    }

    const now = new Date();
    const since = sinceDate(now);
    const month = now.toISOString().slice(0, 7);
    const writeKey = `news:write-calls:${month}`;
    const checkKey = `news:check-calls:${month}`;
    const neuronKey = `news:cf-neurons:${now.toISOString().slice(0, 10)}`;
    const neuronBudget = createRedisNeuronBudget(redis, neuronKey, DAILY_NEURON_CAP);

    async function bump(key: string): Promise<number> {
      const count = Number(await redis!.incrby(key, 1));
      if (count === 1) {
        await redis!.expire(key, COUNTER_TTL_SECONDS);
      }
      return count;
    }

    const freeWriterOn = writerChain().some(model => model !== 'claude-sonnet-5-6');

    const beforeWriting = async (): Promise<boolean> => {
      if (startedAtMs + MODEL_CALL_DEADLINE_MS - Date.now() < MODEL_CALL_MIN_LEFT_MS) {
        throw new TimeBudgetError();
      }
      if (freeWriterOn) return true;
      try {
        const count = await bump(writeKey);
        return count <= MONTHLY_WRITE_CAP;
      } catch (err) {
        console.error('[NewsRun] Write counter failed:', err);
        return false;
      }
    };

    const countedAsk = async (model: ModelId, request: AskRequest): Promise<unknown | null> => {
      const leftMs = startedAtMs + MODEL_CALL_DEADLINE_MS - Date.now();
      if (leftMs < MODEL_CALL_MIN_LEFT_MS) {
        throw new TimeBudgetError();
      }
      const timeoutMs = Math.min(MODEL_CALL_MAX_TIMEOUT_MS, leftMs);
      if (model === 'claude-sonnet-5-6' && freeWriterOn) {
        let count: number;
        try {
          count = await bump(writeKey);
        } catch (err) {
          console.error('[NewsRun] Write counter failed:', err);
          throw new ModelError('cap', 'cap: write counter failed');
        }
        if (count > MONTHLY_WRITE_CAP) {
          throw new ModelError('cap', 'cap: monthly write cap');
        }
      }
      if (model === 'claude-haiku-5-5') {
        let count: number;
        try {
          count = await bump(checkKey);
        } catch (err) {
          console.error('[NewsRun] Check counter failed:', err);
          throw new ModelError('cap', 'cap: check counter failed');
        }
        if (count > MONTHLY_CHECK_CAP) {
          throw new ModelError('cap', 'cap: monthly check cap');
        }
      }
      try {
        return await askModel(model, { ...request, timeoutMs }, neuronBudget);
      } catch (err) {
        if (
          err instanceof ModelError &&
          (err.kind === 'rate-limit' || err.kind === 'cap') &&
          model !== 'claude-sonnet-5-6' &&
          model !== 'claude-haiku-5-5'
        ) {
          throw new ModelError('temporary', err.message, err.retryAfterMs);
        }
        throw err;
      }
    };

    const store: CardStore = { cards: loaded.cards, checkedAt: loaded.checkedAt };
    const state = loaded.state;

    return await processDocuments({
      since,
      store,
      state,
      save: async (nextStore, nextState) => {
        await saveStore(nextStore, nextState);
      },
      deps: {
        listDocuments: defaultListDocuments,
        fetchUnits: defaultFetchUnits,
        writeCard: units => defaultWriteCard(units, countedAsk),
        findSame: (unit, cards) => defaultFindSame(unit, cards, countedAsk),
        writerReady: defaultWriterReady,
        now: () => new Date(),
      },
      budget: {
        deadlineMs: Math.max(0, startedAtMs + NEWS_DEADLINE_MS - Date.now()),
        maxUnits: Number.MAX_SAFE_INTEGER,
        beforeWriting,
      },
    });
  } finally {
    if (tookLock) {
      try {
        await redis.del(RUN_LOCK_KEY);
      } catch (err) {
        console.error('[NewsRun] Lock release failed:', err);
      }
    }
  }
}
