import * as cache from '../cache.js';
import type { CardStore, NewsState, StoredCard } from './types.js';
import seed from '../../data/news-seed.json' with { type: 'json' };

export const CARDS_KEY = 'news:cards:v1';
export const STATE_KEY = 'news:state:v1';

export interface NewsStore extends CardStore {
  state: NewsState;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCard(value: unknown): value is StoredCard {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || typeof value.title !== 'string') return false;
  if (typeof value.category !== 'string') return false;
  if (!Array.isArray(value.whatChanges) || !Array.isArray(value.whoIsAffected)) return false;
  if (!Array.isArray(value.dates) || !Array.isArray(value.sources)) return false;
  if (typeof value.officialText !== 'string') return false;
  if (value.writer !== null && typeof value.writer !== 'string') return false;
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') return false;
  if (value.needsWriting !== undefined && typeof value.needsWriting !== 'boolean') return false;
  return true;
}

function isCardStore(value: unknown): value is CardStore {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.cards) || !value.cards.every(isCard)) return false;
  return typeof value.checkedAt === 'string';
}

function isNewsState(value: unknown): value is NewsState {
  return isRecord(value) && isRecord(value.units) && isRecord(value.docs);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function seedStore(): NewsStore {
  const source = seed as unknown as {
    cards?: unknown;
    checkedAt?: unknown;
    state?: unknown;
  };
  const cards = Array.isArray(source.cards) && source.cards.every(isCard)
    ? clone(source.cards as StoredCard[])
    : [];
  const checkedAt = typeof source.checkedAt === 'string' ? source.checkedAt : '';
  const state = isNewsState(source.state)
    ? clone(source.state)
    : { units: {}, docs: {} };
  return { cards, checkedAt, state };
}

export async function loadStore(): Promise<NewsStore> {
  const rawCards = await cache.getFresh(CARDS_KEY);
  const rawState = await cache.getFresh(STATE_KEY);
  const cards = isCardStore(rawCards) ? rawCards : null;
  const state = isNewsState(rawState) ? rawState : null;

  if (!cards) {
    const seedData = seedStore();
    return {
      cards: seedData.cards,
      checkedAt: seedData.checkedAt,
      state: state ?? seedData.state,
    };
  }

  return {
    cards: cards.cards,
    checkedAt: cards.checkedAt,
    state: state ?? { units: {}, docs: {} },
  };
}

export async function saveStore(store: CardStore, state: NewsState): Promise<void> {
  await cache.setStrict(CARDS_KEY, { cards: store.cards, checkedAt: store.checkedAt });
  await cache.setStrict(STATE_KEY, state);
}
