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

/** Company forms are unique across the country, so only bare names need the town. */
export function bodyKey(name: string, town: string | undefined): string {
  const { form } = legalName(name);
  return form ? `form:${form}` : `town:${placeKey(town)}`;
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
  let key = bodyKey(body.name, body.town);
  const licensed = new Set(current.map(e => bodyKey(e.name, e.town)));
  const used = new Set([key]);
  let own = byBody.get(key) ?? [];

  // Follow a change of town or name back in time, as long as only one other body
  // can be the earlier self.
  while (own.length > 0) {
    const first = own[0];
    if (first.type !== 'added' && first.type !== 'updated') break;
    const day = first.date.slice(0, 10);
    const earlier = [...byBody].filter(([other, list]) => {
      if (used.has(other) || licensed.has(other)) return false;
      const last = list[list.length - 1];
      return first.type === 'added'
        ? last.type === 'removed' && last.date.slice(0, 10) === day
        : last.type !== 'removed' && last.date.slice(0, 10) < day;
    });
    if (earlier.length !== 1) break;
    [key] = earlier[0];
    used.add(key);
    own = [...earlier[0][1], ...own];
  }
  return own;
}
