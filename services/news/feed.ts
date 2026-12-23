import type { GroundingChunk, NewsItem, UpdatesResponse } from '../../types.js';
import { toNewsItem } from './card.js';
import { loadStore } from './store.js';
import type { CardSource, StoredCard } from './types.js';

function newestSource(card: StoredCard): CardSource | undefined {
  const sources = Array.isArray(card.sources) ? card.sources : [];
  let newest: CardSource | undefined;
  for (const source of sources) {
    if (!source) continue;
    if (!newest || String(source.published || '') > String(newest.published || '')) {
      newest = source;
    }
  }
  return newest;
}

function compareCards(left: StoredCard, right: StoredCard): number {
  const leftNewest = newestSource(left);
  const rightNewest = newestSource(right);
  const leftDate = leftNewest ? String(leftNewest.published || '') : '';
  const rightDate = rightNewest ? String(rightNewest.published || '') : '';
  if (leftDate !== rightDate) return rightDate.localeCompare(leftDate);
  const leftRules = leftNewest && leftNewest.kind === 'rules' ? 1 : 0;
  const rightRules = rightNewest && rightNewest.kind === 'rules' ? 1 : 0;
  return rightRules - leftRules;
}

function londonDate(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find(part => part.type === 'year')?.value;
  const month = parts.find(part => part.type === 'month')?.value;
  const day = parts.find(part => part.type === 'day')?.value;
  if (!year || !month || !day) return date.toISOString().slice(0, 10);
  return `${year}-${month}-${day}`;
}

export async function getFeed(now: Date = new Date()): Promise<UpdatesResponse> {
  const store = await loadStore();
  const cards = [...store.cards].sort(compareCards);
  const shown = cards.slice(0, 20);
  const today = londonDate(now);
  const items: NewsItem[] = shown.map(card => toNewsItem(card, today));

  const sources: GroundingChunk[] = [];
  const seen = new Set<string>();
  for (const card of shown) {
    for (const source of card.sources) {
      if (!source || typeof source.url !== 'string' || !source.url) continue;
      if (seen.has(source.url)) continue;
      seen.add(source.url);
      sources.push({ web: { uri: source.url, title: source.title } });
      if (sources.length >= 12) break;
    }
    if (sources.length >= 12) break;
  }

  return { items, sources, checkedAt: store.checkedAt };
}

export async function getArchive(now: Date = new Date()): Promise<NewsItem[]> {
  const store = await loadStore();
  const cards = [...store.cards].sort(compareCards);
  const today = londonDate(now);
  return cards.map(card => toNewsItem(card, today));
}
