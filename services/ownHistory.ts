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

function placeKey(town: string | undefined): string {
  return (town ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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

/**
 * `records` are sorted by date and already share the name's base.
 * `current` holds every register entry with that base, so a town that still has
 * its own licence is never read as somebody's old address.
 */
export function ownRecords<T extends LedgerRecord>(
  records: readonly T[],
  body: Body,
  current: readonly Body[]
): T[] {
  const byBody = new Map<string, T[]>();
  for (const r of records) {
    const key = bodyKey(r.data.company, r.data.city);
    const list = byBody.get(key);
    if (list) list.push(r);
    else byBody.set(key, [r]);
  }
  const start = bodyKey(body.name, body.town);
  const licensed = new Set(current.map(e => bodyKey(e.name, e.town)));
  // Records without a town belong to nobody in particular, unless the name only
  // ever stood for one body.
  if (isPlaceless(start) && (byBody.size > 1 || licensed.size > 1)) return [];
  const used = new Set([start]);
  let own = byBody.get(start) ?? [];

  // Follow a change of town or name back in time: one body left and one arrived
  // on the same day, and nobody else did either.
  while (own.length > 0 && own[0].type === 'added') {
    const day = own[0].date.slice(0, 10);
    const arrived = [...byBody].filter(([, list]) =>
      list.some(r => r.type === 'added' && r.date.slice(0, 10) === day)
    );
    const left = [...byBody].filter(([, list]) => {
      const last = list[list.length - 1];
      return last.type === 'removed' && last.date.slice(0, 10) === day;
    });
    if (arrived.length !== 1 || left.length !== 1) break;
    const [key, list] = left[0];
    if (used.has(key) || licensed.has(key) || isPlaceless(key)) break;
    used.add(key);
    own = [...list, ...own];
  }
  return own;
}
