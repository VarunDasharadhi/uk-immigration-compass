/**
 * aiService.ts
 * Sponsor register, historical ledger and petitions services.
 */

import { NewsItem, UpdatesResponse, SponsorCheckResult, SponsorNewsItem, SponsorChangeItem, SponsorCandidate, SponsorMovements, PetitionItem, PetitionsResult, PetitionSignatureSnapshot } from '../types.js';
import * as cache from './cache.js';
import { canonicalName } from '../utils/canonicalName.js';
import { legalName, LegalName } from '../utils/legalName.js';
import { bodyKey, mayBeOlder, ownRecords, placeKey, samePlace } from './ownHistory.js';
import * as sponsorStore from './sponsorStore.js';
import { gzipTextToBase64, gunzipBase64ToText, hsetBatched } from './sponsorStore.js';

export { canonicalName };

// ─── helpers ────────────────────────────────────────────────────────────────

// ─── GOV.UK sponsor register (CSV-based, authoritative) ──────────────────────

export interface RegisterEntry {
  name: string;
  town: string;
  typeRating: string;
  route: string;
}

export const SPONSOR_REGISTER_UNAVAILABLE_MESSAGE =
  'We could not load the sponsor register just now. Please try again shortly.';

const workerRegister: RegisterEntry[] = [];

// Bumped every time refreshSponsorRegister() repopulates workerRegister, so
// consumers that build a derived view of the register (e.g. the sponsor
// directory) know when to rebuild rather than serving a stale snapshot.
let registerVersion = 0;

export function getRegisterSnapshot(): { entries: readonly RegisterEntry[]; version: number } {
  return { entries: workerRegister, version: registerVersion };
}

// Companies whose latest historical-ledger event is 'removed' — i.e. no
// longer licensed. Built from the same pre-fetched ledger data as
// findExternalHistory, so a half-word search for a revoked company can
// surface it as a candidate too, not just currently-active ones.
const revokedRegister: RegisterEntry[] = [];

export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let inQuotes = false;
  let cell = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cell += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      cells.push(cell.replace(/^"|"$/g, '').trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.replace(/^"|"$/g, '').trim());
  return cells;
}

export async function fetchRegisterCsvUrl(): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const resp = await fetch(
      'https://www.gov.uk/government/publications/register-of-licensed-sponsors-workers',
      { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; UKImmigrationCompass/1.0)' } }
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const html = await resp.text();
    const patterns = [
      /href="(https:\/\/assets\.publishing\.service\.gov\.uk[^"]+\.csv)"/i,
      /href="(\/government\/uploads[^"]+\.csv)"/i,
      /href="([^"]+Tier_2[^"]+\.csv)"/i,
    ];
    for (const pat of patterns) {
      const m = html.match(pat);
      if (m) return m[1].startsWith('http') ? m[1] : `https://www.gov.uk${m[1]}`;
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Downloads and parses the live CSV from gov.uk into workerRegister. Not
// persisted to the shared cache: the parsed register is ~24MB, well over
// Upstash's 10MB free-tier max request size, so a Redis write would just
// fail silently on every cold start for no benefit. Exported so the nightly
// refresh cycle can call it directly, mirroring refreshPetitions — that one is
// small enough to cache, this one isn't.
export interface RefreshOptions {
  strict?: boolean;
}

async function loadSponsorRegister(): Promise<boolean> {
  const csvUrl = await fetchRegisterCsvUrl();
  if (!csvUrl) { console.error('[Register] CSV URL not found on gov.uk'); return false; }
  console.log('[Register] Downloading from', csvUrl);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60_000);
  let text: string;
  try {
    const resp = await fetch(csvUrl, { signal: ctrl.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    text = await resp.text();
  } finally {
    clearTimeout(timer);
  }

  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) { console.error('[Register] CSV appears empty'); return false; }

  const headers = parseCsvLine(lines[0]).map(h => h.toLowerCase());
  const nameIdx = headers.findIndex(h => h.includes('organisation') || h === 'name');
  const townIdx = headers.findIndex(h => h.includes('town') || h.includes('city'));
  const typeIdx = headers.findIndex(h => h.includes('type') && h.includes('rating'));
  const routeIdx = headers.findIndex(h => h.includes('route'));

  if (nameIdx === -1) { console.error('[Register] Name column not found. Headers:', headers.join(', ')); return false; }

  workerRegister.length = 0;
  for (let i = 1; i < lines.length; i++) {
    const row = parseCsvLine(lines[i]);
    const name = row[nameIdx]?.trim();
    if (!name) continue;
    workerRegister.push({
      name,
      town: townIdx >= 0 ? row[townIdx]?.trim() ?? '' : '',
      typeRating: typeIdx >= 0 ? row[typeIdx]?.trim() ?? '' : '',
      route: routeIdx >= 0 ? row[routeIdx]?.trim() ?? '' : '',
    });
  }
  registerVersion++;
  console.log(`[Register] Loaded ${workerRegister.length} licensed sponsors`);
  // The sidebar's added/removed list is derived from this register, so drop
  // the shared copy and let the next request recompute it from fresh data.
  recentMovementsCache = null;
  await invalidateRecentSponsorChanges();
  return true;
}

export async function refreshSponsorRegister(options: RefreshOptions = {}): Promise<void> {
  const strict = options.strict === true;
  let loaded: boolean;
  try {
    loaded = await loadSponsorRegister();
  } catch (err) {
    console.error('[Register] Failed to load:', err);
    if (strict) throw err;
    return;
  }
  if (!loaded && strict) throw new Error('Sponsor register was not loaded');
}

// Substring check anchored to word boundaries, so "tesco" doesn't match inside
// unrelated names like "atesco" purely because the characters happen to appear
// in sequence.
function containsAsWords(haystack: string, needle: string): boolean {
  return (' ' + haystack + ' ').includes(' ' + needle + ' ');
}

// Classic Levenshtein edit distance, used to tolerate typos in tier 5.
function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  const al = a.length;
  const bl = b.length;
  if (al === 0) return bl;
  if (bl === 0) return al;

  let prev = new Array(bl + 1);
  for (let j = 0; j <= bl; j++) prev[j] = j;

  for (let i = 1; i <= al; i++) {
    const curr = new Array(bl + 1);
    curr[0] = i;
    for (let j = 1; j <= bl; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,      // deletion
        curr[j - 1] + 1,  // insertion
        prev[j - 1] + cost // substitution
      );
    }
    prev = curr;
  }
  return prev[bl];
}

// High-confidence match: the query has to identify one legal entity. The raw
// case-insensitive name wins first (as before), then legalName identity
// (base plus legal form) replaces the old canonicalName comparison so
// meaningful words like "services" and "consulting" are never discarded.
//
// The CSV has one row per (organisation, route) pair — 10.6% of companies
// sponsor under more than one route and so appear as multiple rows with the
// exact same name (e.g. "Capgemini UK PLC" has separate rows for Skilled
// Worker, Graduate Trainee, and Senior/Specialist Worker). Returns every row
// for the matched company, not just the first, so none of its routes get
// silently dropped.
interface ExactSponsorMatch {
  kind: 'licensed' | 'ambiguous' | 'trade';
  entries: RegisterEntry[];
}

function matchesLegalQuery(q: LegalName, e: LegalName): boolean {
  if (!q.base || q.base !== e.base) return false;
  if (q.form) return e.form === q.form;
  return true;
}

function matchesTradeQuery(q: LegalName, e: LegalName): boolean {
  if (!e.trade) return false;
  return matchesLegalQuery(q, legalName(e.trade));
}

function distinctEntriesByName(entries: RegisterEntry[]): RegisterEntry[] {
  const seen = new Set<string>();
  const result: RegisterEntry[] = [];
  for (const e of entries) {
    const key = e.name.toLowerCase().trim();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(e);
  }
  return result;
}

function distinctEntriesByNameAndTown(entries: RegisterEntry[]): RegisterEntry[] {
  const seen = new Set<string>();
  const result: RegisterEntry[] = [];
  for (const e of entries) {
    const key = `${e.name.toLowerCase().trim()}|${townKey(e.town)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(e);
  }
  return result;
}

function townKey(town: string | undefined): string {
  // A town written only as "-" is no town, which the page calls "Unknown".
  return typeof town === 'string' && town.trim() ? placeKey(town) || 'unknown' : '';
}

function narrowToTown(entries: RegisterEntry[], town: string | undefined): RegisterEntry[] {
  const key = townKey(town);
  if (!key || entries.length === 0) return entries;
  const matches = entries.filter(e => samePlace(e.town, key));
  return matches.length > 0 ? matches : entries;
}

const EXACT_AMBIGUOUS_NOTE =
  'We are not sure which company is meant. Choose the company you intended from the matches below.';

function searchRegisterExact(all: RegisterEntry[], name: string, town?: string): ExactSponsorMatch | null {
  const qRaw = name.toLowerCase().trim();
  const q = legalName(name);
  // A town comes from a pick. For a bare name only entries in that town count, so a
  // removed sponsor never opens as a namesake licensed elsewhere.
  const pool = townKey(town) && q.base && !q.form
    ? all.filter(e => {
        const ln = legalName(e.name);
        return ln.base === q.base && samePlace(e.town, town) && ln.trade === q.trade;
      })
    : all;
  if (pool.length === 0) return null;
  const rawMatches = pool.filter(e => e.name.toLowerCase().trim() === qRaw);
  if (rawMatches.length > 0) {
    // A town is only sent when someone picked this exact entry from a list, so
    // it answers the question; asking again would show the same list for ever.
    const picked = townKey(town) ? rawMatches.filter(e => samePlace(e.town, town)) : [];
    if (picked.length > 0) return { kind: 'licensed', entries: picked };
    let entries = rawMatches;
    if (q.base && !q.form) {
      const sameBase = pool.filter(e => legalName(e.name).base === q.base);
      if (sameBase.some(e => legalName(e.name).form)) {
        entries = sameBase;
      }
    }
    entries = narrowToTown(entries, town);
    const towns = new Set(entries.map(e => townKey(e.town)));
    const allNoForm = entries.every(e => !legalName(e.name).form);
    const hasForm = entries.some(e => legalName(e.name).form);
    const mixedBareAndForm = !q.form && !allNoForm && hasForm && entries.some(e => !legalName(e.name).form);
    if ((allNoForm && towns.size > 1) || mixedBareAndForm) {
      return {
        kind: 'ambiguous',
        entries: distinctEntriesByNameAndTown(entries),
      };
    }
    return { kind: 'licensed', entries };
  }

  if (!q.base) return null;

  const matches = narrowToTown(
    pool.filter(e => matchesLegalQuery(q, legalName(e.name))),
    town
  );
  if (matches.length > 0) {
    const forms = new Set<string>();
    for (const e of matches) {
      const ln = legalName(e.name);
      if (ln.form) forms.add(ln.form);
    }
    // A bare name next to a Ltd/LLP/plc one may be a different body, even in one town.
    let ambiguous = forms.size > 1 || (forms.size === 1 && matches.some(e => !legalName(e.name).form));
    const rawNames = new Set(matches.map(e => e.name.toLowerCase().trim()));
    const towns = new Set(matches.map(e => townKey(e.town)));
    const allNoForm = matches.every(e => !legalName(e.name).form);
    if (!ambiguous && allNoForm && towns.size > 1) ambiguous = true;
    if (!ambiguous && rawNames.size > 1 && towns.size > 1) ambiguous = true;

    if (ambiguous) {
      return {
        kind: 'ambiguous',
        entries: distinctEntriesByNameAndTown(matches),
      };
    }
    return { kind: 'licensed', entries: matches };
  }

  const tradeMatches = narrowToTown(
    pool.filter(e => matchesTradeQuery(q, legalName(e.name))),
    town
  );
  if (tradeMatches.length > 0) {
    return { kind: 'trade', entries: distinctEntriesByName(tradeMatches) };
  }

  return null;
}

// Half/partial match — one name contains the other as a whole word or sequence
// of words, in either direction ("Deloitte" ⊂ "Deloitte LLP", "Tesco Stores Ltd
// UK" ⊃ "Tesco Stores"). Word-boundary anchored so "tesco" doesn't match inside
// an unrelated name like "atesco". Returns every match, closest-length first.
function collectSubstringMatches(qNorm: string, pool: RegisterEntry[]): RegisterEntry[] {
  if (qNorm.length < 3) return [];
  const matches: { entry: RegisterEntry; diff: number }[] = [];
  for (const e of pool) {
    const en = canonicalName(e.name);
    if (!en) continue;
    if (containsAsWords(en, qNorm) || containsAsWords(qNorm, en)) {
      matches.push({ entry: e, diff: Math.abs(en.length - qNorm.length) });
    }
  }
  matches.sort((a, b) => a.diff - b.diff);
  return matches.map(m => m.entry);
}

// All distinctive query words present in the entry name (word-based partial
// match). Short words (2-3 chars) are kept so acronym-style names (BT, IBM,
// HSBC) aren't filtered out. Each word is matched at a word boundary, not as a
// raw substring, for the same reason as collectSubstringMatches.
function collectWordOverlapMatches(qNorm: string, pool: RegisterEntry[]): RegisterEntry[] {
  const words = [...new Set(qNorm.split(/\s+/).filter(w => w.length >= 2))];
  if (words.length === 0) return [];
  const matches: RegisterEntry[] = [];
  for (const e of pool) {
    const en = canonicalName(e.name);
    if (!en) continue;
    const isMatch = words.length >= 2
      ? words.every(w => containsAsWords(en, w))
      : en.startsWith(words[0]); // single distinctive word: anchored at the start
    if (isMatch) matches.push(e);
  }
  return matches;
}

// Fuzzy match for typos / near-misses (bounded edit distance). Allows ~30% of
// characters to differ (min 2), so "Diloitte" still finds "Deloitte". Returns
// every match within the threshold, closest-distance first.
function collectFuzzyMatches(qNorm: string, pool: RegisterEntry[]): RegisterEntry[] {
  if (qNorm.length < 3) return [];
  const maxAllowed = Math.max(2, Math.floor(qNorm.length * 0.3));
  const firstChar = qNorm[0];
  const matches: { entry: RegisterEntry; dist: number }[] = [];
  for (const e of pool) {
    const en = canonicalName(e.name);
    if (!en) continue;
    // Cheap pre-filters (first letter, then length) so the DP only runs on
    // plausibly-close names — typos essentially never change the first
    // letter, and this is the difference between ~1s and ~10ms per query
    // across a 142k-row pool.
    if (en[0] !== firstChar || Math.abs(en.length - qNorm.length) > maxAllowed + 4) continue;
    const dist = levenshteinDistance(qNorm, en);
    if (dist <= maxAllowed) matches.push({ entry: e, dist });
  }
  matches.sort((a, b) => a.dist - b.dist);
  return matches.map(m => m.entry);
}

// Fuzzy match against individual WORDS of each candidate, not the whole
// canonical name. collectFuzzyMatches alone misses "tescoo" -> "Tesco Stores
// Limited": the query is 6 chars, the full canonical name is 12 ("tesco
// stores"), too big a length gap for the whole-string comparison. But "tescoo"
// is only 1 edit away from the word "tesco" inside it. Single-word queries
// only, and only tried when nothing else matched (last resort, and the most
// expensive tier — comparing against every word of every entry).
function collectFuzzyWordMatches(qNorm: string, pool: RegisterEntry[]): RegisterEntry[] {
  if (qNorm.length < 3 || qNorm.includes(' ')) return [];
  const maxAllowed = Math.max(1, Math.floor(qNorm.length * 0.25));
  const firstChar = qNorm[0];
  const matches: { entry: RegisterEntry; dist: number }[] = [];
  for (const e of pool) {
    const en = canonicalName(e.name);
    if (!en) continue;
    let bestDist = Infinity;
    for (const w of en.split(/\s+/)) {
      // Cheap checks before the DP call: typos essentially never change the
      // first letter, and length must be plausibly close. Without this,
      // scanning every word of every one of 142k entries takes ~1.7s per
      // query instead of tens of milliseconds.
      if (w.length < 3 || w[0] !== firstChar || Math.abs(w.length - qNorm.length) > maxAllowed + 2) continue;
      const dist = levenshteinDistance(qNorm, w);
      if (dist < bestDist) bestDist = dist;
    }
    if (bestDist <= maxAllowed) matches.push({ entry: e, dist: bestDist });
  }
  matches.sort((a, b) => a.dist - b.dist);
  return matches.map(m => m.entry);
}

function collectCandidatesFromPool(qNorm: string, pool: RegisterEntry[], limit: number): RegisterEntry[] {
  const seen = new Set<string>();
  const result: RegisterEntry[] = [];
  // Word-level fuzzy comes before whole-string fuzzy: a typo'd short brand
  // name ("tescoo") matching the word "tesco" inside "Tesco Stores Limited"
  // is a far stronger signal than a coincidental whole-string match to an
  // unrelated short company name ("Atesco Consultancy Ltd"). Without this
  // ordering, collectFuzzyMatches finds *something* first and the better
  // word-level match never gets a look-in.
  // Each tier runs only when the ones before it left room: a full list never
  // looks at later tiers, so the answer is the same and most searches are faster.
  const tiers = [
    collectSubstringMatches,
    collectWordOverlapMatches,
    collectFuzzyWordMatches,
    collectFuzzyMatches,
  ];
  for (const collect of tiers) {
    for (const e of collect(qNorm, pool)) {
      const key = e.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(e);
      if (result.length >= limit) return result;
    }
  }
  return result;
}

// Low-confidence candidates: names that only partially/fuzzily resemble the
// query. Good for surfacing typo-tolerant suggestions ("Diloitte" -> "Deloitte
// LLP"), but NOT safe to treat as a confirmed identity match — a name like
// "Johnson & Johnson Ltd" can legitimately be a different, separately-licensed
// entity from "Johnson & Johnson Medical Ltd" (or "Saltlake" from an unrelated
// "Saltlake Ltd GK Dental Hawick"), and string similarity alone can't tell them
// apart — even when there's only a single candidate. Callers must always let
// the user confirm which one (if any) they meant.
//
// Searches both the current register AND the revoked-company index, so a
// mangled half-word search for a revoked company ("TB Accountants &") can
// still surface the real (revoked) entity, not just unrelated active
// companies that happen to share a word. Each candidate is tagged with which
// pool it came from so the UI never presents a revoked suggestion as if it
// were live.
function searchRegisterCandidates(
  activePool: RegisterEntry[],
  revokedPool: RegisterEntry[],
  name: string,
  limit: number = 5
): SponsorCandidate[] {
  const qNorm = canonicalName(name);
  const active = collectCandidatesFromPool(qNorm, activePool, limit).map(e => toCandidate(e, 'Licensed'));
  const revoked = collectCandidatesFromPool(qNorm, revokedPool, limit).map(e => toCandidate(e, 'Revoked'));

  // Interleave rather than concatenate: without this, `limit` active matches
  // would crowd out a genuinely-relevant revoked one before it ever gets seen.
  const seen = new Set<string>();
  const result: SponsorCandidate[] = [];
  let ai = 0, ri = 0;
  while (result.length < limit && (ai < active.length || ri < revoked.length)) {
    if (ai < active.length) {
      const c = active[ai++];
      const key = c.name.toLowerCase();
      if (!seen.has(key)) { seen.add(key); result.push(c); }
    }
    if (result.length >= limit) break;
    if (ri < revoked.length) {
      const c = revoked[ri++];
      const key = c.name.toLowerCase();
      if (!seen.has(key)) { seen.add(key); result.push(c); }
    }
  }
  return result;
}

// ─── UK Parliament petitions (official API, no AI involved) ─────────────────

// Search terms broad enough to surface the real highest-signature immigration
// petitions (e.g. asylum/deportation petitions routinely outrank anything
// matching just "immigration"), deduped by petition id across terms below.
const PETITION_SEARCH_TERMS = [
  'immigration', 'visa', 'asylum', 'ILR', 'deportation', 'migration', 'migrant',
  'refugee', 'settlement', 'citizenship', 'leave to remain', 'long residence',
  'small boats', 'youth mobility', 'foreign', 'skilled worker',
  'bringing dependants', 'care workers', 'youth experience', 'spouse',
];

// Applied to the petition's title only (not its background text): titles
// reliably state what the petition is actually about, while background text
// can mention "immigration" in passing on totally unrelated petitions (e.g. a
// petition about hate crime whose background blames "misinformation about
// minorities and immigration").
const PETITION_TITLE_RELEVANCE = new RegExp([
  '\\bvisas?\\b',
  '\\bimmigration\\b',
  '\\bimmigrants?\\b',
  '\\basylum\\b',
  '\\bdeport\\w*\\b',
  '\\bmigrants?\\b',
  '\\bmigration\\b',
  '\\bilr\\b',
  '\\bindefinite leave\\b',
  '\\bleave to remain\\b',
  '\\bsettled status\\b',
  '\\b(?:earned|permanent|ilr) settlement\\b',
  '\\bsettlement (?:routes?|rules?|pathways?|eligibility|schemes?|status|requirements?)\\b',
  '\\brefugees?\\b',
  '\\bbnos?\\b',
  '(?:^|[^A-Za-z0-9])bn\\(o\\)s?(?![A-Za-z0-9])',
  '\\bborder (?:control|security|force)\\b',
  '\\bforeign (?:nationals?|criminals?|offenders?)\\b',
  '\\bsmall boats?\\b',
  '\\bchannel crossings?\\b',
  '\\blong residence\\b',
  '\\byouth (?:mobility|experience|scheme)\\b',
  '\\bspouse (?:visas?|income)\\b',
  '\\bcitizenship pathway\\b',
  '\\boverseas (?:care )?workers?\\b',
  '\\bbritish citizenship\\b',
  '\\bcitizenship (?:fees?|applications?|ceremon(?:y|ies))\\b',
  '\\bnaturalisation\\b',
  '\\bskilled workers?\\b',
  '\\bwork permits?\\b',
  '\\bsponsor(?:\'s)? licences?\\b',
  '\\bbringing depend[ae]nts?\\b',
].join('|'), 'i');

const MAX_SUMMARY_LENGTH = 240;

function summarizePetitionBackground(background: string): string {
  const text = (background || '').replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_SUMMARY_LENGTH) return text;

  const windowText = text.slice(0, MAX_SUMMARY_LENGTH);
  let sentenceEnd = -1;
  for (let i = 0; i < windowText.length; i++) {
    const ch = windowText[i];
    if (ch !== '.' && ch !== '!' && ch !== '?') continue;
    const next = text[i + 1];
    if (next && !/\s/.test(next)) continue;
    if (ch === '.') {
      const prev = text[i - 1] || '';
      if (/\d/.test(prev) && /\d/.test(next)) continue;
      const before = text.slice(Math.max(0, i - 3), i + 1).toLowerCase();
      if (before === 'e.g.' || before === 'i.e.') continue;
    }
    const endLength = i + 1;
    if (endLength >= 80 && endLength <= MAX_SUMMARY_LENGTH) {
      sentenceEnd = endLength;
    }
  }
  if (sentenceEnd !== -1) return text.slice(0, sentenceEnd).trimEnd();

  const lastSpace = text.lastIndexOf(' ', MAX_SUMMARY_LENGTH - 1);
  const cut = lastSpace > 0 ? lastSpace : MAX_SUMMARY_LENGTH - 1;
  return `${text.slice(0, cut).trimEnd()}…`;
}

interface ParliamentPetitionAttributes {
  action: string;
  background: string;
  signature_count: number;
  state: string;
  debate_outcome_at: string | null;
  debate_scheduled_on: string | null;
  government_response_at: string | null;
  response_threshold_reached_at: string | null;
}

// Parliament pages its JSON API at 25 results. Six pages per term keeps the
// stored set effectively complete (top 100 across all search terms) without
// letting a runaway link list stretch the nightly cron.
const PETITION_MAX_PAGES = 6;
const PETITION_FETCH_CONCURRENCY = 4;
// Hard ceiling on what gets cached; the petitions page reveals these
// progressively, so breadth costs the UI nothing.
const MAX_STORED_PETITIONS = 100;

async function fetchPetitionsPage(url: string): Promise<{ items: { id: number; attrs: ParliamentPetitionAttributes }[]; next: string | null; ok: boolean }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    if (!resp.ok) return { items: [], next: null, ok: false };
    const json = await resp.json() as { data?: { id: number; attributes: ParliamentPetitionAttributes }[]; links?: { next?: string | null } };
    return {
      items: (json.data || []).map(p => ({ id: p.id, attrs: p.attributes })),
      next: json.links?.next || null,
      ok: true,
    };
  } catch {
    return { items: [], next: null, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPetitionsForTerm(term: string): Promise<{ items: { id: number; attrs: ParliamentPetitionAttributes }[]; ok: boolean }> {
  const all: { id: number; attrs: ParliamentPetitionAttributes }[] = [];
  let ok = true;
  let url: string | null = `https://petition.parliament.uk/petitions.json?state=open&q=${encodeURIComponent(term)}`;
  for (let page = 0; url && page < PETITION_MAX_PAGES; page++) {
    const pageResult = await fetchPetitionsPage(url);
    if (!pageResult.ok) {
      ok = false;
      break;
    }
    all.push(...pageResult.items);
    url = pageResult.next;
  }
  return { items: all, ok };
}

function petitionStatus(attrs: ParliamentPetitionAttributes): string {
  if (attrs.state !== 'open') return 'Closed';
  if (attrs.debate_outcome_at) return 'Debated in Parliament';
  if (attrs.debate_scheduled_on) return 'Debate Scheduled';
  if (attrs.government_response_at) return 'Government Responded';
  if (attrs.response_threshold_reached_at) return 'Awaiting Response';
  return 'Open';
}

// Parliament's API only exposes a live signature count, not history, so a
// real velocity graph has to be built from our own snapshots over time
// (one per calendar day, taken whenever this refreshes) rather than a single
// live call. Keeps the last 14 days.
async function recordSignatureSnapshot(petitions: PetitionItem[]): Promise<PetitionSignatureSnapshot[]> {
  const today = new Date().toISOString().slice(0, 10);
  const total = petitions.reduce((sum, p) => sum + (typeof p.signatures === 'number' ? p.signatures : 0), 0);
  const history: PetitionSignatureSnapshot[] = (await cache.get('petition-signature-history')) || [];
  const updated = [...history.filter(h => h.date !== today), { date: today, total }].slice(-14);
  await cache.set('petition-signature-history', updated);
  return updated;
}

export async function refreshPetitions(): Promise<PetitionsResult> {
  const byId = new Map<number, ParliamentPetitionAttributes>();
  const resultsPerTerm: { items: { id: number; attrs: ParliamentPetitionAttributes }[]; ok: boolean }[] = [];
  for (let i = 0; i < PETITION_SEARCH_TERMS.length; i += PETITION_FETCH_CONCURRENCY) {
    const batch = PETITION_SEARCH_TERMS.slice(i, i + PETITION_FETCH_CONCURRENCY);
    const batchResults = await Promise.all(batch.map(fetchPetitionsForTerm));
    if (batchResults.some(result => !result.ok)) {
      throw new Error('Parliament petitions request failed');
    }
    resultsPerTerm.push(...batchResults);
  }
  for (const { items } of resultsPerTerm) {
    for (const { id, attrs } of items) {
      if (attrs.state !== 'open') continue;
      if (!PETITION_TITLE_RELEVANCE.test(attrs.action)) continue;
      if (!byId.has(id)) byId.set(id, attrs);
    }
  }

  const top = [...byId.entries()]
    .sort((a, b) => b[1].signature_count - a[1].signature_count)
    .slice(0, MAX_STORED_PETITIONS);

  const petitions: PetitionItem[] = top.map(([id, attrs]) => ({
    id: `pet-${id}`,
    title: attrs.action.trim(),
    summary: summarizePetitionBackground(attrs.background),
    signatures: attrs.signature_count,
    status: petitionStatus(attrs),
    isActive: true,
    url: `https://petition.parliament.uk/petitions/${id}`,
  }));
  if (petitions.length === 0) {
    throw new Error('Parliament returned no relevant petitions');
  }

  const signatureHistory = await recordSignatureSnapshot(petitions);
  const result: PetitionsResult = {
    petitions,
    sources: petitions.map(p => ({ web: { uri: p.url, title: p.title } })),
    signatureHistory,
  };
  // v4: broader searches, six pages per term, cleaner summaries and closed
  // petitions dropped; the bump stops the stale v3 set from hiding the fuller
  // list until tomorrow's cron (see GOTCHAS.md).
  await cache.set('petitions:v4', result);
  console.log(`[Cache] Refreshed: petitions (${petitions.length} found)`);
  return result;
}

// ─── public getters (serve from cache; refresh once if cold) ─────────────────

// News is paused: the feed getters return nothing. Stored items are left as they are.
export async function getUpdates(): Promise<UpdatesResponse> {
  return { items: [], sources: [] };
}

export async function getUpdatesArchive(): Promise<NewsItem[]> {
  return [];
}

// Parliament's petitions API is public and needs no API key, unlike the other
// feeds — so this has no MOCK/no-key fallback, just cache-then-refresh.
export async function getPetitions(): Promise<PetitionsResult> {
  let cached: any;
  const getFresh = (cache as any).getFresh;
  if (typeof getFresh === 'function') {
    try {
      cached = await getFresh('petitions:v4');
    } catch {
      cached = await cache.get('petitions:v4');
    }
  } else {
    cached = await cache.get('petitions:v4');
  }
  // Shape guard per the cached-value gotcha: never serve a value the client
  // can't render, refresh instead.
  if (cached && Array.isArray(cached.petitions)) return cached;
  return refreshPetitions();
}

export async function getSponsorNews(): Promise<SponsorNewsItem[]> {
  return [];
}

// --- recent register movements (newest adds and removals from the ledger) ---

let recentMovementsCache: { at: number; data: SponsorMovements } | null = null;
const RECENT_CHANGES_TTL_MS = 10 * 60 * 1000;
// The in-process memo above dies with the instance, so a cold function pays
// the full bucket scan again. The whole summary is small, so it also lives in
// the shared Redis cache where every instance can read it in one call. TTL is
// a safety net; the register refresh invalidates it outright.
const RECENT_CHANGES_REDIS_KEY = 'sponsor-recent-changes:v2';
const RECENT_CHANGES_REDIS_TTL_S = 12 * 60 * 60;

function isSponsorMovementsValue(value: unknown): value is SponsorMovements {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.date === 'string' &&
    typeof v.addedTotal === 'number' &&
    typeof v.removedTotal === 'number' &&
    Array.isArray(v.items)
  );
}

/**
 * The latest UTC day with genuine sponsor-register movements, with true
 * totals for that day and a deterministic 6-added + 6-removed selection for
 * the sidebar. Computed at most once every 10 minutes per instance, and
 * shared across instances through Redis; the scan reads only cached buckets.
 */
export async function getRecentSponsorMovements(): Promise<SponsorMovements> {
  let pointer: sponsorStore.SponsorStorePointer | null;
  try {
    pointer = await sponsorStore.getSponsorStorePointer();
  } catch (err) {
    if (sponsorStore.isSponsorStoreError(err)) {
      console.error('[SponsorStore] Pointer read failed:', err);
      throw new Error(SPONSOR_REGISTER_UNAVAILABLE_MESSAGE);
    }
    throw err;
  }
  if (pointer) {
    try {
      return await sponsorStore.readMovements();
    } catch (err) {
      if (sponsorStore.isSponsorStoreError(err)) {
        console.error('[SponsorStore] Movements read failed:', err);
        throw new Error(SPONSOR_REGISTER_UNAVAILABLE_MESSAGE);
      }
      throw err;
    }
  }
  if (recentMovementsCache && Date.now() - recentMovementsCache.at < RECENT_CHANGES_TTL_MS) {
    return recentMovementsCache.data;
  }
  const redis = cache.getRedisClient();
  if (redis) {
    try {
      // Upstash auto-deserializes JSON-looking values, so a value can come
      // back as an object or a string depending on how it was written.
      const raw = await redis.get<string>(RECENT_CHANGES_REDIS_KEY);
      const parsed = typeof raw === 'string' ? (raw ? JSON.parse(raw) : null) : raw;
      if (isSponsorMovementsValue(parsed)) {
        recentMovementsCache = { at: Date.now(), data: parsed };
        return parsed;
      }
    } catch (err) {
      // A shared-cache miss must never fail the request; fall through to the
      // scan, same fail-open pattern as the rate limiter.
      console.error('[SponsorChanges] Shared cache read failed:', err);
    }
  }
  await ensureSponsorDataLoaded();

  const result = await computeRecentSponsorMovements();
  // Never keep an empty summary: one failed register download would blank the sidebar for hours.
  if (!result.date) return result;
  recentMovementsCache = { at: Date.now(), data: result };
  if (redis) {
    try {
      await redis.set(RECENT_CHANGES_REDIS_KEY, JSON.stringify(result), { ex: RECENT_CHANGES_REDIS_TTL_S });
    } catch (err) {
      console.error('[SponsorChanges] Shared cache write failed:', err);
    }
  }
  return result;
}

export async function getRecentSponsorChanges(): Promise<SponsorChangeItem[]> {
  return (await getRecentSponsorMovements()).items;
}

export async function getSponsorDataStamp(): Promise<string | null> {
  try {
    const pointer = await sponsorStore.getSponsorStorePointer();
    return pointer ? pointer.builtAt : null;
  } catch (err) {
    if (sponsorStore.isSponsorStoreError(err)) {
      console.error('[SponsorStore] Stamp read failed:', err);
      throw new Error(SPONSOR_REGISTER_UNAVAILABLE_MESSAGE);
    }
    throw err;
  }
}

/** Called after the register refresh so the sidebar never shows yesterday's ledger. */
export async function invalidateRecentSponsorChanges(): Promise<void> {
  recentMovementsCache = null;
  const redis = cache.getRedisClient();
  if (!redis) return;
  try {
    await redis.del(RECENT_CHANGES_REDIS_KEY);
  } catch (err) {
    console.error('[SponsorChanges] Shared cache invalidate failed:', err);
  }
}

// Builds a "Licensed" result from a confirmed register entry (or entries —
// the CSV has one row per sponsored route, so a company sponsoring under
// multiple routes appears as multiple rows with the exact same name). Only
// called for exact/normalised matches — fuzzy candidates are surfaced
// separately for the user to confirm, never auto-resolved (see
// searchRegisterCandidates for why even a single fuzzy candidate isn't safe
// to treat as a confirmed identity match).
async function buildLicensedResult(
  rows: RegisterEntry[],
  lookupRecords: (companyName: string) => Promise<ExternalHistoryRecord[]>,
  pool: readonly RegisterEntry[]
): Promise<SponsorCheckResult> {
  const reg = rows[0];
  const routes = [...new Set(rows.map(r => r.route).filter(Boolean))];
  const typeRatings = [...new Set(rows.map(r => r.typeRating).filter(Boolean))];

  // CSV format is "Worker (A rating)" / "Temporary Worker (A rating)", not
  // "Grade A" — match the actual text, same pattern as extractRatingFromTiers.
  const ratingMatch = typeRatings.join(' ').match(/\b([AB])\s*rating\b/i);
  const rating = ratingMatch ? `Grade ${ratingMatch[1].toUpperCase()}` : 'Unknown';

  // Grant date/history come from our own pre-fetched historical ledger, not a
  // live lookup — this never blocks on a network call.
  const base = legalName(reg.name).base;
  const current = pool.filter(e => legalName(e.name).base === base);
  const underName = await lookupRecords(reg.name);
  const own = ownRecords(underName, reg, current);
  const history = buildHistoryFromRecords(stripSpuriousRemovals(own), mayBeOlder(underName, own, current));
  // The licence held now began after the last removal, if there was one.
  const lastRemoval = history.map(h => h.status).lastIndexOf('Revoked');

  return {
    companyName: reg.name,
    town: reg.town || 'Unknown',
    rating,
    routes,
    status: 'Licensed',
    natureOfBusiness: 'Unknown',
    dateGranted: history[lastRemoval + 1]?.date || 'Unknown',
    sponsorType: typeRatings.join(', ') || 'Worker',
    notes: 'Confirmed in the current UK Register of Licensed Sponsors (GOV.UK).',
    history,
  };
}

// ─── third-party historical register tracker (add/remove events, exact dates) ─

interface ExternalHistoryRecord {
  date: string;
  type: 'added' | 'removed' | 'updated' | 'none';
  data: { company: string; city?: string; county?: string; tiers?: string[] };
}

const historyBucketCache = new Map<string, ExternalHistoryRecord[]>();

const HISTORY_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const HISTORY_READ_BATCH_SIZE = 100;
const HISTORY_HASH_KEY = 'history-gz:v1';

function allHistoryPrefixes(): string[] {
  const chars = HISTORY_ALPHABET.split('');
  const prefixes: string[] = [];
  for (const a of chars) for (const b of chars) prefixes.push(a + b);
  return prefixes;
}

// licensed-sponsors-uk.com (an independent tracker, not GOV.UK) buckets its
// scraped register snapshots by the first two alphanumeric characters of the
// company name, letters or digits (Deloitte -> de, 3M -> 3m, 24 Store -> 24).
function historyBucketKey(name: string): string | null {
  const chars = String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  return chars.length >= 2 ? chars.slice(0, 2) : null;
}

// A lookup checks both the name as written and the variant with/without a
// leading "The" (the tracker may have filed either form in a different bucket).
function historyBucketKeysForName(name: string): string[] {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return [];
  const keys: string[] = [];
  const add = (candidate: string) => {
    const key = historyBucketKey(candidate);
    if (key && !keys.includes(key)) keys.push(key);
  };
  add(trimmed);
  if (/^the\s+/i.test(trimmed)) add(trimmed.replace(/^the\s+/i, ''));
  else add(`the ${trimmed}`);
  return keys;
}

function isValidHistoryRecord(r: any): r is ExternalHistoryRecord {
  return Boolean(
    r &&
    typeof r === 'object' &&
    r.data &&
    typeof r.data === 'object' &&
    typeof r.data.company === 'string' &&
    r.data.company.trim().length > 0
  );
}

function dateMs(r: ExternalHistoryRecord): number {
  const t = Date.parse(r.date);
  return Number.isFinite(t) ? t : 0;
}

function recordDay(dateStr: string): string {
  if (!dateStr) return '';
  const trimmed = String(dateStr).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const t = Date.parse(trimmed);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toISOString().slice(0, 10);
}

const HISTORY_PRIMED_MARKER = 'history-buckets-primed-at';
const HISTORY_REFRESH_INTERVAL_MS = 20 * 60 * 60 * 1000; // ~20h, matches the nightly cadence with slack

function parseHistoryText(text: string): ExternalHistoryRecord[] {
  const records: ExternalHistoryRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isValidHistoryRecord(parsed)) records.push(parsed);
    } catch { /* skip malformed line */ }
  }
  return records;
}

function historyReadClient(): any | null {
  const getter = (cache as any).getSponsorStoreClient;
  if (typeof getter !== 'function') return null;
  try {
    return getter('read')?.client ?? null;
  } catch {
    return null;
  }
}

type HistoryWriteMode =
  | { kind: 'hash'; client: any }
  | { kind: 'local' }
  | { kind: 'none' };

function historyWriteMode(): HistoryWriteMode {
  if (process.env.VERCEL_ENV === 'preview') return { kind: 'none' };
  const getter = (cache as any).getSponsorStoreClient;
  if (typeof getter === 'function') {
    try {
      const target = getter('write');
      if (target?.client) return { kind: 'hash', client: target.client };
    } catch {
      // fall back to local cache below
    }
  }
  return { kind: 'local' };
}

async function readHistoryHashFields(
  client: any,
  prefixes: string[]
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < prefixes.length; i += HISTORY_READ_BATCH_SIZE) {
    const chunk = prefixes.slice(i, i + HISTORY_READ_BATCH_SIZE);
    const res = await client.hmget(HISTORY_HASH_KEY, ...chunk);
    let values: (string | null)[];
    if (Array.isArray(res)) {
      values = chunk.map((_, index) => (typeof res[index] === 'string' ? res[index] : null));
    } else if (res && typeof res === 'object') {
      values = chunk.map(prefix => {
        const value = (res as Record<string, unknown>)[prefix];
        return typeof value === 'string' ? value : null;
      });
    } else {
      values = chunk.map(() => null);
    }
    chunk.forEach((prefix, index) => out.set(prefix, values[index]));
  }
  return out;
}

async function readOldHistoryText(prefix: string): Promise<string | null> {
  const cached = await cache.get(`history-bucket:${prefix}`);
  return typeof cached === 'string' ? cached : null;
}

const HISTORY_OLD_READ_GROUP_SIZE = 50;

async function readOldHistoryTexts(prefixes: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < prefixes.length; i += HISTORY_OLD_READ_GROUP_SIZE) {
    const chunk = prefixes.slice(i, i + HISTORY_OLD_READ_GROUP_SIZE);
    const texts = await Promise.all(chunk.map(prefix => readOldHistoryText(prefix)));
    chunk.forEach((prefix, index) => out.set(prefix, texts[index]));
  }
  return out;
}

// Search-time read: cache only, never a live fetch. Reads the compressed hash
// with HMGET in batches of 100 and falls back to the old per-bucket key when
// the hash has no field for a prefix.
async function fetchHistoryBuckets(prefixes: string[]): Promise<Map<string, ExternalHistoryRecord[]>> {
  const result = new Map<string, ExternalHistoryRecord[]>();
  const missing: string[] = [];
  for (const prefix of prefixes) {
    const cached = historyBucketCache.get(prefix);
    if (cached !== undefined) result.set(prefix, cached);
    else missing.push(prefix);
  }
  if (missing.length === 0) return result;

  const client = historyReadClient();
  let hashValues: Map<string, string | null> | null = null;
  if (client) {
    try {
      hashValues = await readHistoryHashFields(client, missing);
    } catch (err) {
      console.error('[SponsorHistory] Compressed hash read failed:', err);
      throw err;
    }
  }

  const needsOld: string[] = [];
  if (hashValues) {
    for (const prefix of missing) {
      const field = hashValues.get(prefix);
      if (field === null || field === undefined) {
        needsOld.push(prefix);
        continue;
      }
      try {
        const text = gunzipBase64ToText(field);
        const records = parseHistoryText(text);
        historyBucketCache.set(prefix, records);
        result.set(prefix, records);
      } catch (err) {
        // An empty list would read as "never removed", so an unreadable bucket is an error.
        console.error(`[SponsorHistory] Could not decode bucket ${prefix}:`, err);
        throw err;
      }
    }
  } else {
    needsOld.push(...missing);
  }

  if (needsOld.length > 0) {
    const oldTexts = await readOldHistoryTexts(needsOld);
    for (const prefix of needsOld) {
      const text = oldTexts.get(prefix) ?? null;
      if (text !== null) {
        const records = parseHistoryText(text);
        historyBucketCache.set(prefix, records);
        result.set(prefix, records);
      } else {
        result.set(prefix, []);
      }
    }
  }
  return result;
}

interface BucketRefreshStats { changed: number; unchanged: number; }

interface BucketRefreshContext {
  mode: HistoryWriteMode;
  existingHash: Map<string, string | null> | null;
  pendingLocal: Record<string, string>;
  pendingHash: Record<string, string>;
  stats: BucketRefreshStats;
}

// Live fetch for exactly ONE bucket — used only by the prefetch job below,
// never at search time. checkSponsor must never make a live network call.
// A 404 is an empty bucket, not a failure.
async function fetchAndCacheHistoryBucket(
  prefix: string,
  ctx: BucketRefreshContext
): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const resp = await fetch(`https://res.licensed-sponsors-uk.com/history/${prefix}.txt`, { signal: ctrl.signal });
    let text: string;
    if (resp.status === 404) {
      text = '';
    } else if (!resp.ok) {
      return false;
    } else {
      text = await resp.text();
    }

    historyBucketCache.set(prefix, parseHistoryText(text));

    if (ctx.mode.kind === 'hash') {
      const rawPrevious = ctx.existingHash?.get(prefix) ?? null;
      let previous: string | null = null;
      if (typeof rawPrevious === 'string') {
        try {
          previous = gunzipBase64ToText(rawPrevious);
        } catch {
          previous = null;
        }
      }
      if (previous === text) {
        ctx.stats.unchanged++;
      } else {
        ctx.pendingHash[prefix] = text;
        ctx.stats.changed++;
      }
    } else if (ctx.mode.kind === 'local') {
      const cacheKey = `history-bucket:${prefix}`;
      const previous = await cache.get(cacheKey);
      if (previous === text) {
        ctx.stats.unchanged++;
      } else {
        ctx.pendingLocal[cacheKey] = text;
        ctx.stats.changed++;
      }
    } else {
      ctx.stats.changed++;
    }
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// Fetches a list of bucket prefixes with bounded concurrency, returning the
// ones that failed so the caller can retry them.
async function fetchBucketBatch(
  prefixes: string[],
  concurrency: number,
  ctx: BucketRefreshContext
): Promise<string[]> {
  const failed: string[] = [];
  let idx = 0;
  async function worker() {
    while (idx < prefixes.length) {
      const prefix = prefixes[idx++];
      const ok = await fetchAndCacheHistoryBucket(prefix, ctx);
      if (!ok) failed.push(prefix);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return failed;
}

async function writeHistoryPrimedMarker(): Promise<void> {
  const setStrict = (cache as any).setStrict;
  if (typeof setStrict === 'function') {
    await setStrict(HISTORY_PRIMED_MARKER, Date.now());
  } else {
    await cache.set(HISTORY_PRIMED_MARKER, Date.now());
  }
}

// Downloads the ENTIRE historical ledger (all 36x36 letter/digit buckets) and
// reconciles it against our cache. This is the only place that talks to the
// third-party tracker; after this runs, checkSponsor only ever reads what's
// already been fetched, so a user search never waits on a live call. With
// Redis, changed buckets go into the compressed `history-gz:v1` hash in HSET
// requests of at most 4 MB; without Redis they stay on today's disk cache keys.
// The primed marker is written only after every write succeeds.
async function refreshAllHistoryBucketsInternal(): Promise<{ missing: number; total: number }> {
  const prefixes = allHistoryPrefixes();
  const mode = historyWriteMode();
  const ctx: BucketRefreshContext = {
    mode,
    existingHash: null,
    pendingLocal: {},
    pendingHash: {},
    stats: { changed: 0, unchanged: 0 },
  };

  if (mode.kind === 'hash') {
    ctx.existingHash = await readHistoryHashFields(mode.client, prefixes);
  }

  console.log(`[SponsorHistory] Checking historical ledger (${prefixes.length} buckets)...`);
  let toRetry = await fetchBucketBatch(prefixes, 6, ctx);

  for (let attempt = 1; attempt <= 2 && toRetry.length > 0; attempt++) {
    console.log(`[SponsorHistory] Retry pass ${attempt}: ${toRetry.length} buckets`);
    toRetry = await fetchBucketBatch(toRetry, 3, ctx);
  }

  if (toRetry.length > 0) {
    console.warn(`[SponsorHistory] ${toRetry.length} buckets still missing after retries: ${toRetry.join(', ')}`);
  }

  console.log(`[SponsorHistory] ${ctx.stats.changed} buckets changed, ${ctx.stats.unchanged} unchanged`);
  if (mode.kind === 'hash') {
    const fields: Record<string, string> = {};
    for (const [prefix, text] of Object.entries(ctx.pendingHash)) {
      fields[prefix] = gzipTextToBase64(text);
    }
    if (Object.keys(fields).length > 0) {
      await hsetBatched(mode.client, HISTORY_HASH_KEY, fields);
    }
    await writeHistoryPrimedMarker();
  } else if (mode.kind === 'local') {
    await cache.setMany({ ...ctx.pendingLocal, [HISTORY_PRIMED_MARKER]: Date.now() });
  }
  // Preview mode writes no history buckets and no primed marker.
  console.log('[SponsorHistory] Historical ledger reconciled');
  await rebuildRevokedRegisterIndex();
  return { missing: toRetry.length, total: prefixes.length };
}

export async function refreshAllHistoryBuckets(options: RefreshOptions = {}): Promise<void> {
  const strict = options.strict === true;
  let result: { missing: number; total: number };
  try {
    result = await refreshAllHistoryBucketsInternal();
  } catch (err) {
    console.error('[SponsorHistory] Failed to refresh:', err);
    if (strict) throw err;
    return;
  }
  if (strict && result.missing > result.total * 0.1) {
    throw new Error(`Historical ledger still missing ${result.missing} of ${result.total} buckets after retries`);
  }
}

// Cold-start entry point: only re-primes if the ledger is missing or stale,
// so restarting the dev server repeatedly doesn't re-fetch all buckets every
// time. The revoked-company index is in-memory only, so it's rebuilt every
// boot regardless (cheap, reads only from cache, no live fetch).
async function primeHistoryBucketsIfStale(): Promise<void> {
  const lastPrimed = await cache.get(HISTORY_PRIMED_MARKER);
  if (typeof lastPrimed === 'number' && Date.now() - lastPrimed < HISTORY_REFRESH_INTERVAL_MS) {
    console.log('[SponsorHistory] Ledger already primed recently — skipping prefetch');
    await rebuildRevokedRegisterIndex();
    return;
  }
  await refreshAllHistoryBuckets();
}

// Reads many buckets from cache in batched HMGET calls rather than one await
// at a time, so rebuilding the revoked index and scanning for movements stay fast.
async function readHistoryRecordsForPrefixes(prefixes: string[]): Promise<ExternalHistoryRecord[]> {
  const map = await fetchHistoryBuckets(prefixes);
  const all: ExternalHistoryRecord[] = [];
  for (const prefix of prefixes) {
    for (const r of map.get(prefix) ?? []) {
      if (isValidHistoryRecord(r)) all.push(r);
    }
  }
  return all;
}

async function readAllHistoryRecords(): Promise<ExternalHistoryRecord[]> {
  return readHistoryRecordsForPrefixes(allHistoryPrefixes());
}

export async function readAllHistoryEntriesWithPrefix(): Promise<{
  prefix: string;
  record: ExternalHistoryRecord;
}[]> {
  const prefixes = allHistoryPrefixes();
  const map = await fetchHistoryBuckets(prefixes);
  const out: { prefix: string; record: ExternalHistoryRecord }[] = [];
  for (const prefix of prefixes) {
    for (const r of map.get(prefix) ?? []) {
      if (isValidHistoryRecord(r)) out.push({ prefix, record: r });
    }
  }
  return out;
}

function extractRatingFromTiers(tiers: string[]): string {
  const m = tiers.join(' ').match(/\b([AB])\s*rating\b/i);
  return m ? `Grade ${m[1].toUpperCase()}` : 'Unknown';
}

function toCandidate(e: RegisterEntry, status: 'Licensed' | 'Revoked'): SponsorCandidate {
  return { name: e.name, town: e.town || 'Unknown', route: e.route || 'Unknown', status };
}

interface CompanyRecordGroup {
  base: string;
  form: string;
  key: string;
  records: ExternalHistoryRecord[];
}

function sortRecordsByDate(records: ExternalHistoryRecord[]): ExternalHistoryRecord[] {
  return records.slice().sort((a, b) => dateMs(a) - dateMs(b));
}

// Groups ledger records by legalName base+form, treating a missing form as
// compatible with the single non-empty form seen for that base.
function groupRecordsByCompany(records: ExternalHistoryRecord[]): Map<string, CompanyRecordGroup> {
  const formsByBase = new Map<string, Set<string>>();
  for (const r of records) {
    if (!isValidHistoryRecord(r)) continue;
    const ln = legalName(r.data.company);
    if (!ln.base || !ln.form) continue;
    let forms = formsByBase.get(ln.base);
    if (!forms) { forms = new Set(); formsByBase.set(ln.base, forms); }
    forms.add(ln.form);
  }

  const groups = new Map<string, CompanyRecordGroup>();
  for (const r of records) {
    if (!isValidHistoryRecord(r)) continue;
    const ln = legalName(r.data.company);
    if (!ln.base) continue;
    let form = ln.form;
    if (!form) {
      const forms = formsByBase.get(ln.base);
      if (forms && forms.size === 1) form = [...forms][0];
    }
    const base = ln.base.replace(/\s+/g, '');
    const key = `${base}|${form}`;
    let group = groups.get(key);
    if (!group) {
      group = { base, form, key, records: [] };
      groups.set(key, group);
    }
    group.records.push(r);
  }
  return groups;
}

// Rebuilds the in-memory revoked-company index from our own pre-fetched
// ledger (never a live fetch, fetchHistoryBucket only reads from cache).
// Groups every record by legalName base+form across all buckets, keeps only
// the most recent event per company, and keeps the company if that event is
// a removal. Run after any ledger update, and once at boot even when the
// ledger didn't need refreshing (this index is in-memory only and doesn't
// survive a restart).
async function rebuildRevokedRegisterIndex(): Promise<void> {
  const records = await readAllHistoryRecords();
  const groups = groupRecordsByCompany(records);

  revokedRegister.length = 0;
  for (const group of groups.values()) {
    const cleaned = stripSpuriousRemovals(sortRecordsByDate(group.records));
    const latest = cleaned[cleaned.length - 1];
    if (!latest || latest.type !== 'removed') continue;
    const tiers = latest.data.tiers || [];
    revokedRegister.push({
      name: latest.data.company,
      town: latest.data.city || '',
      typeRating: tiers.join(', '),
      route: tiers.length ? (tiers[0].includes(' - ') ? tiers[0].split(' - ').pop()!.trim() : tiers[0]) : '',
    });
  }
  console.log(`[SponsorHistory] Revoked-company index built: ${revokedRegister.length} entries`);
}

// A real sponsor-license revocation-then-relicensing takes months (a fresh
// application, vetting, etc.), never days. A 'removed' record immediately
// followed by an 'added' record within this window is not a real event —
// it's noise from a bad snapshot on the upstream scraper's side. Confirmed
// live: a single scrape glitch marked ~789 companies "removed" on
// 2026-06-05 and the same ~789 companies "added" again 3 days later, on
// 2026-06-08 — an exact-matching count, across effectively the whole
// register, that our ledger otherwise displays as a false revoke/re-grant
// blip on every affected company's history.
const SPURIOUS_REMOVAL_GAP_MS = 30 * 24 * 60 * 60 * 1000;

function stripSpuriousRemovals(records: ExternalHistoryRecord[]): ExternalHistoryRecord[] {
  const dayTypes = new Map<string, { added: boolean; removed: boolean }>();
  for (const r of records) {
    if (r.type !== 'added' && r.type !== 'removed') continue;
    const day = recordDay(r.date);
    if (!day) continue;
    const entry = dayTypes.get(day) || { added: false, removed: false };
    if (r.type === 'added') entry.added = true;
    else entry.removed = true;
    dayTypes.set(day, entry);
  }
  const renameDays = new Set<string>();
  for (const [day, types] of dayTypes) {
    if (types.added && types.removed) renameDays.add(day);
  }

  const remaining = records.filter(r => {
    if (r.type !== 'added' && r.type !== 'removed') return true;
    return !renameDays.has(recordDay(r.date));
  });

  const cleaned: ExternalHistoryRecord[] = [];
  for (let i = 0; i < remaining.length; i++) {
    const r = remaining[i];
    const next = remaining[i + 1];
    const gap = next ? dateMs(next) - dateMs(r) : 0;
    if (
      r.type === 'removed' &&
      next?.type === 'added' &&
      gap >= 0 &&
      gap < SPURIOUS_REMOVAL_GAP_MS
    ) {
      i++; // also skip the paired 'added' — it isn't a real re-grant either
      continue;
    }
    cleaned.push(r);
  }
  return cleaned;
}

// All historical records under one name, oldest first, from our own pre-fetched
// ledger. A bare name can cover several bodies: see ownRecords.
// Shared by buildLicensedResult (currently-licensed companies) and
// findExternalHistory (removed ones) — same data source, same lookup.
async function findCompanyRecords(companyName: string): Promise<ExternalHistoryRecord[]> {
  const q = legalName(companyName);
  if (!q.base) return [];
  const prefixes = historyBucketKeysForName(companyName);
  if (prefixes.length === 0) return [];
  const buckets = await fetchHistoryBuckets(prefixes);
  const records: ExternalHistoryRecord[] = [];
  for (const prefix of prefixes) {
    for (const r of buckets.get(prefix) ?? []) if (isValidHistoryRecord(r)) records.push(r);
  }
  if (records.length === 0) return [];
  return records
    .filter(r => matchesLegalQuery(q, legalName(r.data.company)))
    .sort((a, b) => dateMs(a) - dateMs(b));
}

function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function buildCurrentRegisterIndex(): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const entry of workerRegister) {
    const ln = legalName(entry.name);
    if (!ln.base) continue;
    const base = ln.base.replace(/\s+/g, '');
    let forms = index.get(base);
    if (!forms) { forms = new Set(); index.set(base, forms); }
    forms.add(ln.form);
  }
  return index;
}

function isOnCurrentRegister(index: Map<string, Set<string>>, base: string, form: string): boolean {
  const forms = index.get(base);
  if (!forms) return false;
  for (const regForm of forms) {
    if (regForm === '' || form === '' || regForm === form) return true;
  }
  return false;
}

function latestRecordBeforeDay(records: ExternalHistoryRecord[], day: string): ExternalHistoryRecord | undefined {
  let latest: ExternalHistoryRecord | undefined;
  for (const r of records) {
    const d = recordDay(r.date);
    if (!d || d >= day) continue;
    if (!latest || dateMs(r) >= dateMs(latest)) latest = r;
  }
  return latest;
}

interface DayMovementEntry {
  item: SponsorChangeItem;
}

interface DayMovementBucket {
  added: Map<string, DayMovementEntry>;
  removed: Map<string, DayMovementEntry>;
}

async function computeRecentSponsorMovements(): Promise<SponsorMovements> {
  const empty: SponsorMovements = { date: '', addedTotal: 0, removedTotal: 0, items: [] };
  if (workerRegister.length === 0) return empty;

  const allRecords = await readAllHistoryRecords();
  const groups = groupRecordsByCompany(allRecords);
  const registerIndex = buildCurrentRegisterIndex();
  const dayBuckets = new Map<string, DayMovementBucket>();

  for (const group of groups.values()) {
    const records = sortRecordsByDate(group.records).filter(r => recordDay(r.date) !== '');
    const byDay = new Map<string, ExternalHistoryRecord[]>();
    for (const r of records) {
      const day = recordDay(r.date);
      let list = byDay.get(day);
      if (!list) { list = []; byDay.set(day, list); }
      list.push(r);
    }

    const days = [...byDay.keys()].sort();
    for (const day of days) {
      const dayRecords = byDay.get(day)!;
      const adds = dayRecords.filter(r => r.type === 'added');
      const removes = dayRecords.filter(r => r.type === 'removed');
      if (adds.length > 0 && removes.length > 0) continue;

      if (adds.length > 0) {
        const rep = adds[adds.length - 1];
        const previous = latestRecordBeforeDay(records, day);
        let genuine = true;
        if (previous) {
          if (previous.type !== 'removed') {
            genuine = false;
          } else {
            const removedAt = dateMs(previous);
            const addedAt = dateMs(rep);
            const gap = addedAt - removedAt;
            if (gap >= 0 && gap < SPURIOUS_REMOVAL_GAP_MS) genuine = false;
          }
        }
        if (genuine) {
          let bucket = dayBuckets.get(day);
          if (!bucket) { bucket = { added: new Map(), removed: new Map() }; dayBuckets.set(day, bucket); }
          bucket.added.set(group.key, {
            item: { company: rep.data.company, town: rep.data.city || '', type: 'added', date: rep.date },
          });
        }
      }

      if (removes.length > 0) {
        if (isOnCurrentRegister(registerIndex, group.base, group.form)) continue;
        const rep = removes[removes.length - 1];
        let bucket = dayBuckets.get(day);
        if (!bucket) { bucket = { added: new Map(), removed: new Map() }; dayBuckets.set(day, bucket); }
        bucket.removed.set(group.key, {
          item: { company: rep.data.company, town: rep.data.city || '', type: 'removed', date: rep.date },
        });
      }
    }
  }

  const genuineDays = [...dayBuckets.entries()]
    .filter(([, bucket]) => bucket.added.size > 0 || bucket.removed.size > 0)
    .map(([day]) => day)
    .sort();
  if (genuineDays.length === 0) return empty;

  const date = genuineDays[genuineDays.length - 1];
  const bucket = dayBuckets.get(date)!;
  const pick = (items: SponsorChangeItem[]): SponsorChangeItem[] =>
    items
      .slice()
      .sort((a, b) => {
        const ha = fnv1aHash(`${date}|${a.company}`);
        const hb = fnv1aHash(`${date}|${b.company}`);
        if (ha !== hb) return ha - hb;
        return a.company.localeCompare(b.company);
      })
      .slice(0, 6);
  const addedItems = pick([...bucket.added.values()].map(v => v.item));
  const removedItems = pick([...bucket.removed.values()].map(v => v.item));

  return {
    date,
    addedTotal: bucket.added.size,
    removedTotal: bucket.removed.size,
    items: [...addedItems, ...removedItems],
  };
}

export function getLoadedRegisterEntries(): readonly RegisterEntry[] {
  return workerRegister;
}

export function getLoadedRevokedEntries(): readonly RegisterEntry[] {
  return revokedRegister;
}

export async function computeSponsorMovementsForPublish(): Promise<SponsorMovements> {
  return computeRecentSponsorMovements();
}

function buildHistoryFromRecords(records: ExternalHistoryRecord[], olderPossible: boolean): { date: string; status: string; details: string }[] {
  const history = records
    .filter(r => r.type === 'added' || r.type === 'removed')
    .map(r => ({
      date: r.date.slice(0, 10),
      status: r.type === 'added' ? 'Granted' : 'Revoked',
      details: r.type === 'added'
        ? 'Added to the UK Register of Licensed Sponsors.'
        : 'Removed from the UK Register of Licensed Sponsors (the public register does not disclose whether this was revocation, surrender, or expiry).',
    }));
  if (olderPossible && records[0]?.type === 'added' && history.length > 0) {
    history[0].details =
      'First observed under this name and town on the UK Register of Licensed Sponsors (exact grant date unknown).';
  }
  if (!history.some(h => h.status === 'Granted') && records.length > 0) {
    history.unshift({
      date: records[0].date.slice(0, 10),
      status: 'Granted',
      details: 'First observed on the UK Register of Licensed Sponsors (exact grant date unknown).',
    });
  }
  return history;
}

// Cross-checks a company absent from the current CSV register against our
// pre-fetched historical ledger. GOV.UK itself publishes no "removed
// sponsors" list, so this is the only source of truth for why a company
// disappeared. Returns null if it's not in the ledger either, or if the
// ledger disagrees with the company being absent from our current register.
async function findExternalHistory(
  companyName: string,
  lookupRecords: (companyName: string) => Promise<ExternalHistoryRecord[]>,
  town: string,
  pool: readonly RegisterEntry[]
): Promise<SponsorCheckResult | null> {
  const underName = await lookupRecords(companyName);
  const q = legalName(companyName);
  const current = pool.filter(e => legalName(e.name).base === q.base);
  // Several bodies can share a bare name. Take the one in the town asked for, else
  // the one seen last that has really left the register.
  const bodies = new Map<string, ExternalHistoryRecord[]>();
  for (const { data } of [...underName].reverse()) {
    const key = bodyKey(data.company, data.city);
    if (!bodies.has(key)) {
      bodies.set(key, ownRecords(underName, { name: data.company, town: data.city }, current));
    }
  }
  // The old town of a sponsor that moved is not a separate sponsor that was removed.
  const earlierSelves = new Set<string>();
  for (const [key, own] of bodies) {
    for (const r of own) {
      const part = bodyKey(r.data.company, r.data.city);
      if (part !== key) earlierSelves.add(part);
    }
  }
  let matches: ExternalHistoryRecord[] = [];
  let olderPossible = false;
  for (const [key, all] of bodies) {
    const last = all.at(-1);
    if (!last || earlierSelves.has(key)) continue;
    if (town && !q.form) {
      if (!samePlace(last.data.city, town)) continue;
      if (legalName(last.data.company).trade !== q.trade) continue;
    }
    const own = stripSpuriousRemovals(all);
    if (own.at(-1)?.type !== 'removed') continue;
    matches = own;
    olderPossible = mayBeOlder(underName, all, current);
    break;
  }
  if (matches.length === 0) return null;
  const latest = matches[matches.length - 1];

  const history = buildHistoryFromRecords(matches, olderPossible);
  const lastKnownTiers = [...matches].reverse().find(r => r.data.tiers && r.data.tiers.length)?.data.tiers || [];

  return {
    companyName: latest.data.company,
    town: latest.data.city || 'Unknown',
    rating: extractRatingFromTiers(lastKnownTiers),
    routes: [...new Set(lastKnownTiers.map(t => (t.includes(' - ') ? t.split(' - ').pop()!.trim() : t)))],
    status: 'Revoked',
    natureOfBusiness: 'Unknown',
    dateGranted: history.find(h => h.status === 'Granted')?.date || 'Unknown',
    sponsorType: lastKnownTiers.join(', ') || 'Worker',
    notes: `Removed from the UK Register of Licensed Sponsors on ${latest.date.slice(0, 10)}.`,
    history,
  };
}

// Strips common conversational wrapping ("is X a real company", "does X
// sponsor visas", "the X company", "check X please") down to what's actually
// the company name. Only ever used as a fallback after a raw search finds
// nothing — a query that already resolves on its own is never rewritten, so
// this can't turn a working exact search into a wrong one. Returns null if
// nothing was stripped (no point retrying an identical string).
function simplifyConversationalQuery(input: string): string | null {
  let s = input.trim().replace(/[?!.]+$/g, '').trim();
  if (!s) return null;
  s = s.replace(/\s+(please|pls|thanks|thank you)$/i, '').trim();

  const leadingPatterns = [
    /^is there a company called\s+/i,
    /^is there an?\s+/i,
    /^(the )?company called\s+/i,
    /^(check|verify|search(\s+for)?|find|look\s*up|tell me about|what about|who is|who sponsors|can you check)\s+/i,
    /^sponsors?(hip)? for\s+/i,
    /^(is|does|can|could|will|has|was)\s+/i,
    /^the\s+/i,
  ];
  for (const pat of leadingPatterns) {
    const next = s.replace(pat, '').trim();
    if (next && next !== s) { s = next; break; }
  }

  const trailingPatterns = [
    /\s+sponsors?\s+(me|visas?|jobs?)$/i,
    /\s+visa sponsors?$/i,
    /\s+(a\s+)?real company$/i,
    /\s+(a\s+)?licen[cs]ed sponsors?$/i,
    /\s+hold(ing)?\s+a\s+(sponsor\s+)?licen[cs]e$/i,
    /\s+(the\s+)?company$/i,
  ];
  for (const pat of trailingPatterns) {
    const next = s.replace(pat, '').trim();
    if (next && next !== s) { s = next; break; }
  }

  s = s.trim();
  if (!s || s.toLowerCase() === input.trim().toLowerCase()) return null;
  return s;
}

function shardToRegisterPool(shard: sponsorStore.StoreShard): RegisterEntry[] {
  return shard.rows.map(row => ({
    name: row.name,
    town: row.town,
    typeRating: row.typeRating,
    route: row.route,
  }));
}

async function findCompanyRecordsFromStore(companyName: string): Promise<ExternalHistoryRecord[]> {
  const q = legalName(companyName);
  if (!q.base) return [];
  const prefixes = historyBucketKeysForName(companyName);
  if (prefixes.length === 0) return [];
  const shard = await sponsorStore.readShardForBase(q.base);
  const records: ExternalHistoryRecord[] = [];
  for (const prefix of prefixes) {
    for (const r of shard.ledger) {
      if (r.prefix !== prefix) continue;
      records.push({
        date: r.date,
        type: r.type as ExternalHistoryRecord['type'],
        data: { company: r.company, city: r.city, tiers: r.tiers },
      });
    }
  }
  if (records.length === 0) return [];
  return records
    .filter(r => isValidHistoryRecord(r) && matchesLegalQuery(q, legalName(r.data.company)))
    .sort((a, b) => dateMs(a) - dateMs(b));
}

// Every candidate tier only ever needs the names fields for the first
// characters of the query's canonicalName words:
// - collectSubstringMatches: containsAsWords(en, qNorm) means every query word
//   starts a word in en, and containsAsWords(qNorm, en) means en's words are
//   whole query words, so en's first word starts with a query word's first
//   character.
// - collectWordOverlapMatches: every query word starts a word in en; a single
//   word match is en.startsWith(word), also a word start.
// - collectFuzzyWordMatches: only single-word queries, and a match needs a word
//   of en starting with the query word's first character.
// - collectFuzzyMatches: skips any entry whose first canonical character
//   differs from the query's first character.
// So each possible match is in at least one fetched field; sorting by original
// register or revoked index restores the exact pool order the tiers expect.
async function searchRegisterCandidatesFromStore(
  name: string,
  limit: number = 5
): Promise<SponsorCandidate[]> {
  const qNorm = canonicalName(name);
  const chars: string[] = [];
  for (const word of qNorm.split(/\s+/)) {
    if (word) chars.push(word[0]);
  }
  const fields = await sponsorStore.readNamesForChars(chars);
  const activePool: RegisterEntry[] = fields.active.map(entry => ({
    name: entry.name,
    town: entry.town,
    typeRating: '',
    route: entry.route,
  }));
  const removedPool: RegisterEntry[] = fields.removed.map(entry => ({
    name: entry.name,
    town: entry.town,
    typeRating: '',
    route: entry.route,
  }));
  return searchRegisterCandidates(activePool, removedPool, name, limit);
}

function unsureResult(companyName: string, exact: ExactSponsorMatch): SponsorCheckResult {
  return notFoundResult(
    companyName,
    EXACT_AMBIGUOUS_NOTE,
    exact.entries.map(e => toCandidate(e, 'Licensed'))
  );
}

async function checkSponsorOnceFromStore(companyName: string, town: string = ''): Promise<SponsorCheckResult> {
  const place = town.trim().toLowerCase();
  const queryShard = await sponsorStore.readShardForBase(legalName(companyName).base);
  const queryPool = shardToRegisterPool(queryShard);

  // 1. Exact register match: raw name first, then legalName base/form.
  const exact = searchRegisterExact(queryPool, companyName, place);
  if (exact?.kind === 'licensed') {
    return buildLicensedResult(exact.entries, findCompanyRecordsFromStore, queryPool);
  }
  if (exact?.kind === 'ambiguous') return unsureResult(companyName, exact);
  if (exact?.kind === 'trade') {
    const tradeCandidates = exact.entries.slice(0, 5).map(e => toCandidate(e, 'Licensed'));
    const otherCandidates = await searchRegisterCandidatesFromStore(companyName, 5);
    return notFoundResult(
      companyName,
      'This matches a trading name rather than the registered company name. Choose the company you intended from the matches below.',
      mergeCandidateLists(tradeCandidates, otherCandidates)
    );
  }

  // 2. No exact match in the current register, so check the historical ledger.
  const externalHistory = await findExternalHistory(companyName, findCompanyRecordsFromStore, place, queryPool);
  if (externalHistory) return externalHistory;
  const elsewhere = place ? searchRegisterExact(queryPool, companyName) : null;
  if (elsewhere?.kind === 'ambiguous') return unsureResult(companyName, elsewhere);

  // 3. Not found anywhere in our data, so suggest similarly-named entries.
  const candidateEntries = await searchRegisterCandidatesFromStore(companyName, 5);
  return notFoundResult(
    companyName,
    "We couldn't find this company in our records. It may never have held a UK sponsor licence, the name might be spelled differently, or it isn't in our data yet.",
    candidateEntries
  );
}

export async function checkSponsor(companyName: string, town?: string): Promise<SponsorCheckResult> {
  const place = typeof town === 'string' ? town.trim() : '';
  let pointer: sponsorStore.SponsorStorePointer | null;
  try {
    pointer = await sponsorStore.getSponsorStorePointer();
  } catch (err) {
    if (sponsorStore.isSponsorStoreError(err)) {
      console.error('[SponsorStore] Pointer read failed:', err);
      throw new Error(SPONSOR_REGISTER_UNAVAILABLE_MESSAGE);
    }
    throw err;
  }

  if (pointer) {
    try {
      const result = await checkSponsorOnceFromStore(companyName, place);
      // A pick is an exact name, not a sentence to simplify.
      if (result.status !== 'Not Found' || place) return result;
      const queryShard = await sponsorStore.readShardForBase(legalName(companyName).base);
      if (searchRegisterExact(shardToRegisterPool(queryShard), companyName)) return result;
      const simplified = simplifyConversationalQuery(companyName);
      if (!simplified) return result;
      const retry = await checkSponsorOnceFromStore(simplified);
      const retryFoundSomething = retry.status !== 'Not Found' || (retry.candidates && retry.candidates.length > 0);
      return retryFoundSomething ? retry : result;
    } catch (err) {
      if (sponsorStore.isSponsorStoreError(err)) {
        console.error('[SponsorStore] Read failed:', err);
        throw new Error(SPONSOR_REGISTER_UNAVAILABLE_MESSAGE);
      }
      throw err;
    }
  }

  await ensureSponsorDataLoaded();
  if (workerRegister.length === 0) {
    throw new Error(SPONSOR_REGISTER_UNAVAILABLE_MESSAGE);
  }
  const result = await checkSponsorOnce(companyName, place);
  // A pick is an exact name, not a sentence to simplify. A "not sure which company"
  // answer stands too: stripping "the" must not turn it into a yes.
  if (result.status !== 'Not Found' || place || searchRegisterExact(workerRegister, companyName)) return result;

  // Raw query found nothing — a naive/conversational phrasing ("is tesco a
  // real company") often confuses the fuzzy matcher, since filler words like
  // "the"/"a"/"real"/"company" coincidentally match unrelated companies. Try
  // again with the wrapping stripped, and only use that result if it actually
  // found something better than the original blank "Not Found".
  const simplified = simplifyConversationalQuery(companyName);
  if (!simplified) return result;

  const retry = await checkSponsorOnce(simplified);
  const retryFoundSomething = retry.status !== 'Not Found' || (retry.candidates && retry.candidates.length > 0);
  return retryFoundSomething ? retry : result;
}

// Versioned so a search-logic change (like this one) can't be masked by a
// previously-cached result forever — bump the version instead of needing to
// manually clear disk/Redis caches after every fix. Combined with the TTL
// below so future changes self-heal without a version bump too.
const SPONSOR_CACHE_VERSION = 'v6';
const SPONSOR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function notFoundResult(companyName: string, notes: string, candidates?: SponsorCandidate[]): SponsorCheckResult {
  return {
    companyName,
    town: 'Unknown',
    rating: 'Unknown',
    routes: [],
    status: 'Not Found',
    natureOfBusiness: 'Unknown',
    dateGranted: 'Unknown',
    sponsorType: 'Unknown',
    notes,
    history: [],
    candidates: candidates && candidates.length ? candidates : undefined,
  };
}

function mergeCandidateLists(primary: SponsorCandidate[], secondary: SponsorCandidate[]): SponsorCandidate[] {
  const seen = new Set<string>();
  const result: SponsorCandidate[] = [];
  for (const c of [...primary, ...secondary]) {
    const key = c.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(c);
  }
  return result;
}

async function checkSponsorOnce(companyName: string, town: string = ''): Promise<SponsorCheckResult> {
  const place = town.trim().toLowerCase();
  const cacheKey = `sponsor:${SPONSOR_CACHE_VERSION}:${companyName.toLowerCase().trim()}:${place}`;
  const cached = await cache.get(cacheKey);
  if (cached && cache.ageMs(cacheKey) < SPONSOR_CACHE_TTL_MS) return cached;

  // 1. Exact register match: raw name first, then legalName base/form.
  const exact = searchRegisterExact(workerRegister, companyName, place);
  if (exact?.kind === 'licensed') {
    const result = await buildLicensedResult(exact.entries, findCompanyRecords, workerRegister);
    await cache.set(cacheKey, result);
    return result;
  }
  if (exact?.kind === 'ambiguous') {
    const result = unsureResult(companyName, exact);
    await cache.set(cacheKey, result);
    return result;
  }
  if (exact?.kind === 'trade') {
    const tradeCandidates = exact.entries.slice(0, 5).map(e => toCandidate(e, 'Licensed'));
    const otherCandidates = searchRegisterCandidates(workerRegister, revokedRegister, companyName, 5);
    const result = notFoundResult(
      companyName,
      'This matches a trading name rather than the registered company name. Choose the company you intended from the matches below.',
      mergeCandidateLists(tradeCandidates, otherCandidates)
    );
    await cache.set(cacheKey, result);
    return result;
  }

  // 2. No exact match in the current register — check our own pre-fetched
  // historical ledger for a confirmed removal. Everything from here on reads
  // only from our own data; nothing in checkSponsor ever makes a live call.
  const externalHistory = await findExternalHistory(companyName, findCompanyRecords, place, workerRegister);
  if (externalHistory) {
    await cache.set(cacheKey, externalHistory);
    return externalHistory;
  }
  const elsewhere = place ? searchRegisterExact(workerRegister, companyName) : null;
  if (elsewhere?.kind === 'ambiguous') {
    const result = unsureResult(companyName, elsewhere);
    await cache.set(cacheKey, result);
    return result;
  }

  // 3. Not found anywhere in our data — a plain, friendly message, with
  // similarly-named suggestions (from either the current register or the
  // revoked index) since we genuinely don't have a confirmed identity match.
  const candidateEntries = searchRegisterCandidates(workerRegister, revokedRegister, companyName, 5);
  const result = notFoundResult(
    companyName,
    "We couldn't find this company in our records. It may never have held a UK sponsor licence, the name might be spelled differently, or it isn't in our data yet.",
    candidateEntries
  );
  await cache.set(cacheKey, result);
  return result;
}

// ─── startup + daily scheduling ──────────────────────────────────────────────

function msUntilNextMidnight(): number {
  const now = new Date();
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  return midnight.getTime() - now.getTime();
}

async function runDailyRefresh(): Promise<void> {
  console.log('[Cache] Running daily midnight refresh...');
  await Promise.allSettled([
    refreshPetitions(),
    refreshSponsorRegister(),
    refreshAllHistoryBuckets(),
  ]);
  console.log('[Cache] Daily refresh complete');
}

// Loads the current register + revoked index into THIS process's memory if
// they aren't already there. Needed because workerRegister/revokedRegister
// are in-memory only (too big for the shared Redis cache) — on Vercel,
// api/sponsor-status.ts runs as its own isolated function, separate from the
// cron job that calls refreshSponsorRegister() on its own schedule, so
// nothing else ever populates this function's copy. Memoized so concurrent
// requests on the same cold container share one in-flight load instead of
// each kicking off their own GOV.UK fetch.
let sponsorDataLoadPromise: Promise<void> | null = null;
export function ensureSponsorDataLoaded(): Promise<void> {
  if (workerRegister.length > 0 && revokedRegister.length > 0) return Promise.resolve();
  if (!sponsorDataLoadPromise) {
    sponsorDataLoadPromise = Promise.all([
      workerRegister.length === 0 ? refreshSponsorRegister() : Promise.resolve(),
      revokedRegister.length === 0 ? primeHistoryBucketsIfStale() : Promise.resolve(),
    ]).then(() => {
      // A failed register download resolves too: let the next request try again.
      if (workerRegister.length === 0) sponsorDataLoadPromise = null;
    }).catch(err => {
      // Never keep a failed load: the next request must be able to try again.
      sponsorDataLoadPromise = null;
      throw err;
    });
  }
  return sponsorDataLoadPromise;
}

export function initCache(): void {
  cache.load();

  if (!process.env.VERCEL) {
    // The sponsor register and historical ledger are what checkSponsor reads.
    // Load them regardless of whether an AI key is configured, since neither
    // needs one. Vercel instances read the prepared sponsor store instead.
    ensureSponsorDataLoaded().catch(err => console.error('[Register] Background load failed:', err));
  }

  if (!process.env.KV_REST_API_URL) {
    // On Vercel, the midnight cron job + Redis handle cache refresh; skip warm-up to avoid extra API calls.
    // On local/Render (no KV_REST_API_URL), warm up any feeds not yet in the disk cache.
    for (const [key, refreshFn] of [
      ['petitions', refreshPetitions],
    ] as [string, () => Promise<any>][]) {
      if (!cache.has(key)) {
        console.log(`[Cache] Cold start — fetching ${key} in background`);
        refreshFn().catch(err => console.error(`[Cache] Warm-up failed for ${key}:`, err));
      } else {
        console.log(`[Cache] ${key} already cached — serving from disk`);
      }
    }
  } else {
    console.log('[Cache] KV_REST_API_URL detected — skipping warm-up (cron handles refresh)');
  }

  // Vercel runs the cron endpoint instead of an in-process midnight timer.
  if (process.env.VERCEL) return;

  // Schedule first run at local midnight, then every 24h
  const msToMidnight = msUntilNextMidnight();
  console.log(`[Cache] Next midnight refresh in ${Math.round(msToMidnight / 60000)} minutes`);
  setTimeout(() => {
    runDailyRefresh();
    setInterval(runDailyRefresh, 24 * 60 * 60 * 1000);
  }, msToMidnight);
}
