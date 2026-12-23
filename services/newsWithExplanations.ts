import { fetchOfficialNews } from './govuk.js';
import * as cache from './cache.js';
import type { Explanation, OfficialNews, OfficialNewsItem, OfficialRuleItem } from '../types.js';
import sampleExplanations from '../data/sample-explanations.json' with { type: 'json' };

export const EXPLAINED_KEY = 'news:explained:v1';


interface StoredExplanation {
  updatedAt: string;
  explanation: Explanation | null;
}

type ExplanationMap = Record<string, StoredExplanation>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toExplanationMap(raw: unknown): ExplanationMap {
  if (!isRecord(raw)) return {};
  const map: ExplanationMap = {};
  for (const [url, entry] of Object.entries(raw)) {
    if (!isRecord(entry) || typeof entry.updatedAt !== 'string') continue;
    const explanation = entry.explanation;
    if (!isRecord(explanation)) continue;
    map[url] = {
      updatedAt: entry.updatedAt,
      explanation: explanation as unknown as Explanation,
    };
  }
  return map;
}

function attachStored(item: OfficialNewsItem | OfficialRuleItem, map: ExplanationMap): void {
  const entry = map[item.url];
  if (entry && entry.updatedAt === item.date && entry.explanation !== null) {
    item.explanation = entry.explanation;
  }
}

export async function fetchNewsWithExplanations(): Promise<OfficialNews> {
  const news = await fetchOfficialNews();
  let storedMap: ExplanationMap;
  try {
    storedMap = toExplanationMap(await cache.getFresh(EXPLAINED_KEY));
  } catch {
    return news;
  }

  for (const item of news.rules) attachStored(item, storedMap);
  for (const item of news.news) attachStored(item, storedMap);

  if (process.env.VERCEL_ENV === 'preview') {
    const samples = toExplanationMap(sampleExplanations);
    const attachSample = (item: OfficialNewsItem | OfficialRuleItem) => {
      if (item.explanation) return;
      const entry = samples[item.url];
      if (entry && entry.updatedAt === item.date && entry.explanation !== null) {
        item.explanation = entry.explanation;
        item.explanationIsSample = true;
      }
    };
    for (const item of news.rules) attachSample(item);
    for (const item of news.news) attachSample(item);
  }

  return news;
}
