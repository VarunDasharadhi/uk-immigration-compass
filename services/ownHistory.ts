/**
 * ownHistory.ts
 * The history source files records by name only. A registered company name (Ltd,
 * LLP, plc) is unique, but a bare one such as "Riverside Medical Practice" is
 * shared by separate bodies in different towns, so their records arrive mixed.
 * This keeps the records of one body. What cannot be tied to it is left out: a
 * missing date is better than a namesake's.
 */

import { legalName } from '../utils/legalName.js';

export interface LedgerRecord {
  date: string;
  type: 'added' | 'removed' | 'updated' | 'none';
  data: { company: string; city?: string };
}

export interface Body {
  name: string;
  town?: string;
}

export function placeKey(town: string | undefined): string {
  return (town ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Same town, whatever the spelling marks. The page sends "Unknown" for no town. */
export function samePlace(a: string | undefined, b: string | undefined): boolean {
  return (placeKey(a) || 'unknown') === (placeKey(b) || 'unknown');
}

/**
 * Company forms are unique across the country, so only bare names need the town,
 * and the trading name when one person runs two shops there.
 */
export function bodyKey(name: string, town: string | undefined): string {
  const { form, trade } = legalName(name);
  return form ? `form:${form}` : `town:${placeKey(town)}|${trade}`;
}

function isPlaceless(key: string): boolean {
  return key.startsWith('town:|');
}

function groupByBody<T extends LedgerRecord>(records: readonly T[]): Map<string, T[]> {
  const byBody = new Map<string, T[]>();
  for (const r of records) {
    const key = bodyKey(r.data.company, r.data.city);
    const list = byBody.get(key);
    if (list) list.push(r);
    else byBody.set(key, [r]);
  }
  return byBody;
}

/**
 * The records of one body. `records` are sorted by date and already share the
 * name's base; `current` holds every register entry with that base.
 */
export function ownRecords<T extends LedgerRecord>(
  records: readonly T[],
  body: Body,
  current: readonly Body[]
): T[] {
  const byBody = groupByBody(records);
  const key = bodyKey(body.name, body.town);
  // Records without a town belong to nobody in particular, unless the name only
  // ever stood for one body.
  if (isPlaceless(key) && new Set([...byBody.keys(), ...current.map(e => bodyKey(e.name, e.town))]).size > 1) {
    return [];
  }
  return byBody.get(key) ?? [];
}

/**
 * The bodies that look like the old town or name of another one: it left and the
 * other arrived on the same day, and nobody else did either. That is likely a
 * move but not proof, so it only stops us calling the old one removed. Its dates
 * are never lent to the other.
 */
export function earlierSelves(records: readonly LedgerRecord[], current: readonly Body[]): Set<string> {
  const byBody = groupByBody(records);
  const licensed = new Set(current.map(e => bodyKey(e.name, e.town)));
  const found = new Set<string>();
  for (const [key, own] of byBody) {
    if (own[0].type !== 'added') continue;
    const day = own[0].date.slice(0, 10);
    const on = (type: LedgerRecord['type']) =>
      [...byBody].filter(([, list]) => list.some(r => r.type === type && r.date.slice(0, 10) === day));
    const left = on('removed');
    if (on('added').length !== 1 || left.length !== 1) continue;
    const [old, list] = left[0];
    const last = list[list.length - 1];
    if (last.type !== 'removed' || last.date.slice(0, 10) !== day) continue;
    if (old === key || licensed.has(old) || isPlaceless(old)) continue;
    found.add(old);
  }
  return found;
}

/**
 * True when an older record under the name was left out and nobody on today's
 * register accounts for it: it may be this body's own past, so the first date
 * kept is only "since at least".
 */
export function mayBeOlder<T extends LedgerRecord>(
  records: readonly T[],
  own: readonly T[],
  current: readonly Body[]
): boolean {
  if (own.length === 0) return false;
  const licensed = new Set(current.map(e => bodyKey(e.name, e.town)));
  const first = own[0].date.slice(0, 10);
  return records.some(
    r => r.date.slice(0, 10) < first && !own.includes(r) && !licensed.has(bodyKey(r.data.company, r.data.city))
  );
}
