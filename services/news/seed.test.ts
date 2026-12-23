/** @jest-environment node */
import seed from '../../data/news-seed.json';
import { toNewsItem } from './card.js';
import type { NewsState, StoredCard } from './types.js';

const cards = seed.cards as unknown as StoredCard[];
const state = seed.state as unknown as NewsState;
const textOf = (card: StoredCard) =>
  [...card.whatChanges, ...card.whoIsAffected].map(point => point.text).join(' ');

test('every card has its own id and title, and every source belongs to one card', () => {
  expect(new Set(cards.map(card => card.id)).size).toBe(cards.length);
  expect(new Set(cards.map(card => card.title)).size).toBe(cards.length);
  const keys = cards.flatMap(card => card.sources.map(source => source.unitKey));
  expect(new Set(keys).size).toBe(keys.length);
  for (const entry of Object.values(state.units)) {
    if (entry.cardId) expect(cards.some(card => card.id === entry.cardId)).toBe(true);
  }
});

test('the ten year settlement card says what happens after a missed or refused application', () => {
  const card = cards.find(item => /10 years to settle/.test(item.title)) as StoredCard;
  const text = textOf(card);
  expect(text).toContain('one-off');
  expect(text).toContain('refused on an application made on or after 27 January 2027');
  expect(text).toContain('£25,000');
  expect(text).toContain('28 days');
});

test('the Immigration and Asylum Bill is one card and stays a proposal', () => {
  const bill = cards.filter(card => /Independent Immigration Appeals Authority/.test(textOf(card)));
  expect(bill).toHaveLength(1);
  expect(toNewsItem(bill[0], '2026-12-23').status).toBe('Proposed');
});

test('youth mobility cards are filed under Work', () => {
  const found = cards.filter(card => /Youth Mobility/.test(card.title));
  expect(found.length).toBeGreaterThan(0);
  for (const card of found) expect(card.category).toBe('Work');
});
