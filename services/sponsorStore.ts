/**
 * sponsorStore.ts
 * Shared, compressed sponsor-register store backed by Upstash Redis.
 * Values are JSON, gzipped at level 9 and stored as base64 strings.
 */

import crypto from 'crypto';
import zlib from 'zlib';
import * as cache from './cache.js';
import { legalName } from '../utils/legalName.js';
import { canonicalName, primeCanonicalName } from '../utils/canonicalName.js';
import type { SponsorDirectoryResponse, SponsorMovements } from '../types.js';
import type { DirectoryRow } from './sponsorDirectory.js';

export const STORE_VERSION = 'v1';
export const SHARD_COUNT = 2048;
export const NAMES_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DIRECTORY_ROW_PART_CHARS = 1024 * 1024;
const DIRECTORY_PART_GROUP_SIZE = 4;
const SHARD_CACHE_LIMIT = 300;
const POINTER_TTL_MS = 60 * 1000;
const NEW_KEY_TTL_S = 24 * 60 * 60;
const OLD_KEY_TTL_S = 60 * 60;
const LOCK_TTL_S = 10 * 60;
const PREVIEW_TTL_S = 7 * 24 * 60 * 60;
const DEFAULT_MIN_REGISTER_ROWS = 50000;
const DROP_LIMIT_PERCENT = 80;

export interface SponsorStorePointer {
  version: string;
  builtAt: string;
  registerRows: number;
  revokedCount: number;
  shardCount: number;
}

export interface SponsorStoreTarget {
  client: any;
  prefix: string;
}

export interface StoreRegisterRow {
  index: number;
  name: string;
  town: string;
  typeRating: string;
  route: string;
}

export interface StoreLedgerRecord {
  prefix: string;
  date: string;
  type: string;
  company: string;
  city: string;
  tiers: string[];
}

export interface StoreShard {
  rows: StoreRegisterRow[];
  ledger: StoreLedgerRecord[];
}

export interface StoreNameEntry {
  index: number;
  name: string;
  town: string;
  route: string;
}

export interface StoreNamesField {
  active: StoreNameEntry[];
  removed: StoreNameEntry[];
}

export interface SponsorStorePieces {
  register: readonly {
    name: string;
    town?: string;
    typeRating?: string;
    route?: string;
  }[];
  revoked: readonly {
    name: string;
    town?: string;
    typeRating?: string;
    route?: string;
  }[];
  ledger: readonly {
    prefix: string;
    date: string;
    type: string;
    company: string;
    city?: string;
    tiers?: string[];
  }[];
  movements: SponsorMovements;
  directory: {
    rows: readonly DirectoryRow[];
    first: Record<string, SponsorDirectoryResponse>;
    mapGeneratedAt?: string;
  };
}

export interface PublishStoreOptions {
  minRegisterRows?: number;
}

export interface PublishStoreResult extends SponsorStorePointer {
  bytes: number;
}

export class SponsorStoreError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SponsorStoreError';
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

export class SponsorStoreRedisError extends SponsorStoreError {
  constructor(cause?: unknown) {
    super('Redis failed', cause);
    this.name = 'SponsorStoreRedisError';
  }
}

export class SponsorStoreMissingPieceError extends SponsorStoreError {
  constructor(message = 'Sponsor store piece missing') {
    super(message);
    this.name = 'SponsorStoreMissingPieceError';
  }
}

export function isSponsorStoreError(err: unknown): boolean {
  return (
    err instanceof SponsorStoreError ||
    (!!err &&
      typeof err === 'object' &&
      ['SponsorStoreError', 'SponsorStoreRedisError', 'SponsorStoreMissingPieceError'].includes(
        String((err as { name?: string }).name)
      ))
  );
}

function storeBase(prefix: string): string {
  return `${prefix}sponsor-store:${STORE_VERSION}:`;
}

export function currentPointerKey(prefix: string): string {
  return `${storeBase(prefix)}current`;
}

function versionKeys(prefix: string, version: string) {
  const base = `${storeBase(prefix)}${version}:`;
  return {
    shards: `${base}shards`,
    names: `${base}names`,
    directory: `${base}directory`,
    movements: `${base}movements`,
  };
}

export function gzipTextToBase64(text: string): string {
  return zlib.gzipSync(Buffer.from(text, 'utf8'), { level: 9 }).toString('base64');
}

export function gunzipBase64ToText(value: string): string {
  return zlib.gunzipSync(Buffer.from(value, 'base64')).toString('utf8');
}

export function encodeValue(value: unknown): string {
  return gzipTextToBase64(JSON.stringify(value));
}

export function decodeValue<T>(value: string): T {
  return JSON.parse(gunzipBase64ToText(value)) as T;
}

function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function shardIndexForBase(base: string): number {
  return fnv1aHash(base) % SHARD_COUNT;
}

export function splitFieldsBySize(
  fields: Record<string, string>,
  maxBytes: number = MAX_REQUEST_BYTES
): Record<string, string>[] {
  const batches: Record<string, string>[] = [];
  let current: Record<string, string> = {};
  let currentBytes = 2; // surrounding braces
  let count = 0;
  for (const [field, value] of Object.entries(fields)) {
    const entryBytes = Buffer.byteLength(JSON.stringify(field), 'utf8') + 1 + Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (entryBytes + 2 > maxBytes) {
      throw new Error(`HSET field exceeds ${maxBytes} bytes`);
    }
    const extra = entryBytes + (count > 0 ? 1 : 0);
    if (count > 0 && currentBytes + extra > maxBytes) {
      batches.push(current);
      current = {};
      currentBytes = 2;
      count = 0;
    }
    current[field] = value;
    currentBytes += entryBytes + (count > 0 ? 1 : 0);
    count++;
  }
  if (count > 0) batches.push(current);
  return batches;
}

export async function hsetBatched(
  client: any,
  key: string,
  fields: Record<string, string>,
  maxBytes: number = MAX_REQUEST_BYTES
): Promise<void> {
  for (const batch of splitFieldsBySize(fields, maxBytes)) {
    await client.hset(key, batch);
  }
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parsePointer(raw: unknown): SponsorStorePointer | null {
  if (raw === null || raw === undefined) return null;
  let value: any = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      try {
        value = decodeValue(raw);
      } catch {
        throw new SponsorStoreRedisError('pointer is not JSON');
      }
    }
  }
  if (!value || typeof value !== 'object') return null;
  if (
    typeof value.version !== 'string' ||
    typeof value.builtAt !== 'string' ||
    typeof value.registerRows !== 'number' ||
    typeof value.revokedCount !== 'number' ||
    typeof value.shardCount !== 'number'
  ) {
    throw new SponsorStoreRedisError('pointer has an unexpected shape');
  }
  return value as SponsorStorePointer;
}

interface EncodedShard {
  r: string[];
  a: string[];
  t: string[];
  g: (string | number)[][];
  l: (string | (number | string)[])[][];
}

function encodeShard(rows: StoreRegisterRow[], ledger: StoreLedgerRecord[]): EncodedShard {
  const routes: string[] = [];
  const ratings: string[] = [];
  const tiers: string[] = [];
  const routeIndex = new Map<string, number>();
  const ratingIndex = new Map<string, number>();
  const tierIndex = new Map<string, number>();
  const idx = (map: Map<string, number>, list: string[], value: string): number => {
    let i = map.get(value);
    if (i === undefined) {
      i = list.length;
      list.push(value);
      map.set(value, i);
    }
    return i;
  };
  const encodedRows = rows.map(row => [
    row.index,
    row.name,
    row.town,
    idx(routeIndex, routes, row.route),
    idx(ratingIndex, ratings, row.typeRating),
  ]);
  const encodedLedger = ledger.map(record => [
    record.prefix,
    record.date,
    record.type,
    record.company,
    record.city,
    (record.tiers || []).map(t => idx(tierIndex, tiers, t)),
  ]);
  return { r: routes, a: ratings, t: tiers, g: encodedRows, l: encodedLedger };
}

function decodeShard(encoded: EncodedShard): StoreShard {
  const routes = encoded.r || [];
  const ratings = encoded.a || [];
  const tiers = encoded.t || [];
  const rows: StoreRegisterRow[] = (encoded.g || []).map(item => ({
    index: Number(item[0]),
    name: String(item[1] ?? ''),
    town: String(item[2] ?? ''),
    route: routes[Number(item[3])] ?? '',
    typeRating: ratings[Number(item[4])] ?? '',
  }));
  rows.sort((a, b) => a.index - b.index);
  const ledger: StoreLedgerRecord[] = (encoded.l || []).map(item => ({
    prefix: String(item[0] ?? ''),
    date: String(item[1] ?? ''),
    type: String(item[2] ?? ''),
    company: String(item[3] ?? ''),
    city: String(item[4] ?? ''),
    tiers: Array.isArray(item[5]) ? (item[5] as number[]).map(i => tiers[Number(i)] ?? '') : [],
  }));
  return { rows, ledger };
}

interface EncodedDirectoryRows {
  rt: string[];
  gt: string[];
  it: string[];
  lt: string[];
  n: string[];
  t: string[];
  r: number[][];
  g: number[];
  i: number[];
  l: number[];
}

function encodeDirectoryRows(rows: readonly DirectoryRow[]): EncodedDirectoryRows {
  const routesDict: string[] = [];
  const ratingsDict: string[] = [];
  const industriesDict: string[] = [];
  const labelsDict: string[] = [];
  const routesIndex = new Map<string, number>();
  const ratingsIndex = new Map<string, number>();
  const industriesIndex = new Map<string, number>();
  const labelsIndex = new Map<string, number>();
  const idx = (map: Map<string, number>, list: string[], value: string): number => {
    let i = map.get(value);
    if (i === undefined) {
      i = list.length;
      list.push(value);
      map.set(value, i);
    }
    return i;
  };
  const encoded: EncodedDirectoryRows = {
    rt: routesDict,
    gt: ratingsDict,
    it: industriesDict,
    lt: labelsDict,
    n: [],
    t: [],
    r: [],
    g: [],
    i: [],
    l: [],
  };
  for (const row of rows) {
    encoded.n.push(row.name);
    encoded.t.push(row.town);
    encoded.r.push(row.routes.map(route => idx(routesIndex, routesDict, route)));
    encoded.g.push(idx(ratingsIndex, ratingsDict, row.rating));
    encoded.i.push(idx(industriesIndex, industriesDict, row.industry));
    encoded.l.push(idx(labelsIndex, labelsDict, row.industryLabel));
  }
  return encoded;
}

function decodeDirectoryRows(encoded: EncodedDirectoryRows): DirectoryRow[] {
  const routesDict = encoded.rt || [];
  const ratingsDict = encoded.gt || [];
  const industriesDict = encoded.it || [];
  const labelsDict = encoded.lt || [];
  const rows: DirectoryRow[] = [];
  for (let i = 0; i < (encoded.n || []).length; i++) {
    const name = String(encoded.n[i] ?? '');
    const town = String(encoded.t[i] ?? '');
    rows.push({
      name,
      nameLower: name.toLowerCase(),
      town,
      townLower: town.toLowerCase(),
      routes: (encoded.r?.[i] || []).map(index => routesDict[index] ?? ''),
      rating: ratingsDict[encoded.g?.[i]] ?? 'Unknown',
      industry: industriesDict[encoded.i?.[i]] ?? 'unknown',
      industryLabel: labelsDict[encoded.l?.[i]] ?? 'Other / Unknown',
    });
  }
  return rows;
}

function buildShardFields(pieces: SponsorStorePieces): Record<string, string> {
  const rowsByShard: StoreRegisterRow[][] = Array.from({ length: SHARD_COUNT }, () => []);
  const ledgerByShard: StoreLedgerRecord[][] = Array.from({ length: SHARD_COUNT }, () => []);
  const seenRows: Set<number>[] = Array.from({ length: SHARD_COUNT }, () => new Set());

  pieces.register.forEach((entry, index) => {
    const row: StoreRegisterRow = {
      index,
      name: entry.name,
      town: entry.town ?? '',
      typeRating: entry.typeRating ?? '',
      route: entry.route ?? '',
    };
    const ln = legalName(entry.name);
    const bases = new Set<string>();
    bases.add(ln.base);
    if (ln.trade) bases.add(legalName(ln.trade).base);
    for (const base of bases) {
      const shard = shardIndexForBase(base);
      if (!seenRows[shard].has(index)) {
        seenRows[shard].add(index);
        rowsByShard[shard].push(row);
      }
    }
  });

  for (const record of pieces.ledger) {
    const ln = legalName(record.company);
    const shard = shardIndexForBase(ln.base);
    ledgerByShard[shard].push({
      prefix: record.prefix,
      date: record.date,
      type: record.type,
      company: record.company,
      city: record.city ?? '',
      tiers: record.tiers ?? [],
    });
  }

  const fields: Record<string, string> = {};
  for (let shard = 0; shard < SHARD_COUNT; shard++) {
    const encoded = encodeShard(rowsByShard[shard], ledgerByShard[shard]);
    fields[String(shard)] = encodeValue(encoded);
  }
  return fields;
}

function addNameEntries(
  fields: Map<string, { active: StoreNameEntry[]; removed: StoreNameEntry[] }>,
  entries: readonly { name: string; town?: string; route?: string }[],
  list: 'active' | 'removed'
): void {
  const seenNames = new Set<string>();
  entries.forEach((entry, index) => {
    const key = entry.name.toLowerCase();
    if (seenNames.has(key)) return;
    seenNames.add(key);
    const canonical = canonicalName(entry.name);
    if (!canonical) return;
    const chars = new Set<string>();
    for (const word of canonical.split(/\s+/)) {
      if (!word) continue;
      const first = word[0];
      if (first && NAMES_CHARS.includes(first)) chars.add(first);
    }
    const value: StoreNameEntry = {
      index,
      name: entry.name,
      town: entry.town ?? '',
      route: entry.route ?? '',
    };
    for (const ch of chars) {
      let field = fields.get(ch);
      if (!field) {
        field = { active: [], removed: [] };
        fields.set(ch, field);
      }
      field[list].push(value);
    }
  });
}

interface EncodedNamesList {
  i: number[];
  n: string | string[];
  c: string | string[];
  t: number[];
  r: number[];
}

interface EncodedNamesField {
  td: string[];
  rd: string[];
  a: EncodedNamesList;
  r: EncodedNamesList;
}

function packNameColumn(values: string[]): string | string[] {
  if (values.some(value => value.includes('\n') || value === '')) return values;
  return values.join('\n');
}

function unpackNameColumn(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.map(item => String(item));
  if (typeof value !== 'string' || value === '') return [];
  return value.split('\n');
}

function encodeNamesList(
  entries: readonly StoreNameEntry[],
  townIndex: Map<string, number>,
  townDict: string[],
  routeIndex: Map<string, number>,
  routeDict: string[]
): EncodedNamesList {
  const indexDeltas: number[] = [];
  const names: string[] = [];
  const canonicals: string[] = [];
  const towns: number[] = [];
  const routes: number[] = [];
  let previousIndex = 0;
  for (const entry of entries) {
    indexDeltas.push(entry.index - previousIndex);
    previousIndex = entry.index;
    names.push(entry.name);
    canonicals.push(canonicalName(entry.name));
    let town = townIndex.get(entry.town);
    if (town === undefined) {
      town = townDict.length;
      townDict.push(entry.town);
      townIndex.set(entry.town, town);
    }
    towns.push(town);
    let route = routeIndex.get(entry.route);
    if (route === undefined) {
      route = routeDict.length;
      routeDict.push(entry.route);
      routeIndex.set(entry.route, route);
    }
    routes.push(route);
  }
  return {
    i: indexDeltas,
    n: packNameColumn(names),
    c: packNameColumn(canonicals),
    t: towns,
    r: routes,
  };
}

function encodeNamesField(
  active: readonly StoreNameEntry[],
  removed: readonly StoreNameEntry[]
): EncodedNamesField {
  const townDict: string[] = [];
  const routeDict: string[] = [];
  const townIndex = new Map<string, number>();
  const routeIndex = new Map<string, number>();
  return {
    td: townDict,
    rd: routeDict,
    a: encodeNamesList(active, townIndex, townDict, routeIndex, routeDict),
    r: encodeNamesList(removed, townIndex, townDict, routeIndex, routeDict),
  };
}

function decodeNamesList(
  encoded: EncodedNamesList | undefined,
  townDict: string[],
  routeDict: string[]
): StoreNameEntry[] {
  if (!encoded) return [];
  const deltas = encoded.i || [];
  const names = unpackNameColumn(encoded.n);
  const canonicals = unpackNameColumn(encoded.c);
  const towns = encoded.t || [];
  const routes = encoded.r || [];
  const entries: StoreNameEntry[] = [];
  let index = 0;
  for (let i = 0; i < names.length; i++) {
    index += Number(deltas[i] ?? 0);
    const name = names[i] ?? '';
    const canonical = canonicals[i] ?? '';
    primeCanonicalName(name, canonical);
    entries.push({
      index,
      name,
      town: townDict[Number(towns[i])] ?? '',
      route: routeDict[Number(routes[i])] ?? '',
    });
  }
  return entries;
}

function decodeNamesField(encoded: EncodedNamesField): StoreNamesField {
  if (!encoded) return { active: [], removed: [] };
  const townDict = Array.isArray(encoded.td) ? encoded.td.map(String) : [];
  const routeDict = Array.isArray(encoded.rd) ? encoded.rd.map(String) : [];
  return {
    active: decodeNamesList(encoded.a, townDict, routeDict),
    removed: decodeNamesList(encoded.r, townDict, routeDict),
  };
}

function buildNamesFields(pieces: SponsorStorePieces): Record<string, string> {
  const byChar = new Map<string, { active: StoreNameEntry[]; removed: StoreNameEntry[] }>();
  addNameEntries(byChar, pieces.register, 'active');
  addNameEntries(byChar, pieces.revoked, 'removed');
  const fields: Record<string, string> = {};
  for (const ch of NAMES_CHARS) {
    const field = byChar.get(ch) || { active: [], removed: [] };
    fields[ch] = encodeValue(encodeNamesField(field.active, field.removed));
  }
  return fields;
}

function buildDirectoryFields(pieces: SponsorStorePieces): {
  fields: Record<string, string>;
  bytes: number;
} {
  const fields: Record<string, string> = {};
  let bytes = 0;
  const encodedRows = encodeDirectoryRows(pieces.directory.rows);
  const rowsBase64 = encodeValue(encodedRows);
  const parts = Math.max(1, Math.ceil(rowsBase64.length / DIRECTORY_ROW_PART_CHARS));
  for (let i = 0; i < parts; i++) {
    const chunk = rowsBase64.slice(i * DIRECTORY_ROW_PART_CHARS, (i + 1) * DIRECTORY_ROW_PART_CHARS);
    fields[`rows:${i}`] = chunk;
    bytes += Buffer.byteLength(chunk, 'utf8');
  }
  const metaRaw = JSON.stringify({
    parts,
    mapGeneratedAt: pieces.directory.mapGeneratedAt ?? '',
  });
  const meta = gzipTextToBase64(metaRaw);
  fields.meta = meta;
  bytes += meta.length;

  for (const [key, response] of Object.entries(pieces.directory.first || {})) {
    const field = key.startsWith('first:') ? key : `first:${key}`;
    const value = encodeValue(response);
    fields[field] = value;
    bytes += value.length;
  }
  return { fields, bytes };
}

function validateDrop(previous: SponsorStorePointer | null, pieces: SponsorStorePieces): void {
  if (!previous) return;
  const rows = pieces.register.length;
  const removed = pieces.revoked.length;
  if (rows * 100 < previous.registerRows * DROP_LIMIT_PERCENT) {
    throw new Error(`Sponsor register fell more than 20 percent (${previous.registerRows} to ${rows})`);
  }
  if (removed * 100 < previous.revokedCount * DROP_LIMIT_PERCENT) {
    throw new Error(`Removed company count fell more than 20 percent (${previous.revokedCount} to ${removed})`);
  }
}

async function redisRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (first) {
    try {
      return await fn();
    } catch (second) {
      throw new SponsorStoreRedisError(second ?? first);
    }
  }
}

function hashValuesFromResponse(raw: unknown, fields: string[]): (string | null)[] {
  if (Array.isArray(raw)) {
    return fields.map((_, index) => {
      const value = raw[index];
      if (value === null || value === undefined) return null;
      return typeof value === 'string' ? value : String(value);
    });
  }
  if (raw && typeof raw === 'object') {
    return fields.map(field => {
      const value = (raw as Record<string, unknown>)[field];
      if (value === null || value === undefined) return null;
      return typeof value === 'string' ? value : String(value);
    });
  }
  return fields.map(() => null);
}

async function releasePublishLock(client: any, key: string, value: string): Promise<void> {
  try {
    const current = await client.get(key);
    if (current === value) {
      await client.del(key);
    }
  } catch {
    // A failed release is ignored; the lock expires by itself.
  }
}

export async function publishStore(
  target: SponsorStoreTarget,
  pieces: SponsorStorePieces,
  options: PublishStoreOptions = {}
): Promise<PublishStoreResult> {
  const client = target.client;
  const prefix = target.prefix;
  const version = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const keys = versionKeys(prefix, version);
  const newKeys = [keys.shards, keys.names, keys.directory, keys.movements];
  const minRows = options.minRegisterRows ?? DEFAULT_MIN_REGISTER_ROWS;
  let previous: SponsorStorePointer | null = null;
  let pointer: SponsorStorePointer | null = null;
  let totalBytes = 0;

  const lockKey = `${storeBase(prefix)}lock`;
  const lockValue = version;
  let locked = false;

  try {
    const lock = await redisRetry(() =>
      client.set(lockKey, lockValue, { nx: true, ex: LOCK_TTL_S })
    );
    // A lost reply makes the retry meet our own lock: that one is ours.
    if (!lock && (await redisRetry(() => client.get(lockKey))) !== lockValue) {
      throw new Error('Another sponsor publish is running');
    }
    locked = true;

    try {
      const rawPrevious = await redisRetry(() => client.get(currentPointerKey(prefix)));
      try {
        previous = parsePointer(rawPrevious);
      } catch {
        previous = null;
      }

      if (pieces.register.length < minRows) {
        throw new Error(`Sponsor register has ${pieces.register.length} rows, below the minimum ${minRows}`);
      }
      validateDrop(previous, pieces);

      const shardFields = buildShardFields(pieces);
      const namesFields = buildNamesFields(pieces);
      const directory = buildDirectoryFields(pieces);
      const movementsValue = encodeValue(pieces.movements);

      const intended: Record<string, Record<string, string>> = {
        [keys.shards]: shardFields,
        [keys.names]: namesFields,
        [keys.directory]: directory.fields,
      };

      for (const [key, fields] of Object.entries(intended)) {
        const batches = splitFieldsBySize(fields, MAX_REQUEST_BYTES);
        for (let i = 0; i < batches.length; i++) {
          const batch = batches[i];
          await client.hset(key, batch);
          if (i === 0) {
            await redisRetry(() => client.expire(key, NEW_KEY_TTL_S));
          }
        }
        for (const value of Object.values(fields)) totalBytes += Buffer.byteLength(value, 'utf8');
      }
      await redisRetry(() => client.set(keys.movements, movementsValue));
      await redisRetry(() => client.expire(keys.movements, NEW_KEY_TTL_S));
      totalBytes += Buffer.byteLength(movementsValue, 'utf8');

      // Read everything back with HLEN plus HMGET batches of at most 4 MB of
      // expected values, then compare a sha256 per field.
      for (const [key, fields] of Object.entries(intended)) {
        const storedCount = await redisRetry(() => client.hlen(key));
        if (Number(storedCount) !== Object.keys(fields).length) {
          throw new Error(`Read-back field count differs for ${key}`);
        }
        for (const batch of splitFieldsBySize(fields, MAX_REQUEST_BYTES)) {
          const batchFields = Object.keys(batch);
          const raw = await redisRetry(() => client.hmget(key, ...batchFields));
          const values = hashValuesFromResponse(raw, batchFields);
          for (let i = 0; i < batchFields.length; i++) {
            const field = batchFields[i];
            const stored = values[i];
            if (stored === null) throw new Error(`Read-back missing ${field} for ${key}`);
            if (sha256(batch[field]) !== sha256(stored)) {
              throw new Error(`Read-back sha256 differs for ${field} in ${key}`);
            }
          }
        }
      }
      const movementRaw = await redisRetry(() => client.get(keys.movements));
      const movementText = typeof movementRaw === 'string' ? movementRaw : String(movementRaw ?? '');
      if (movementRaw === null || movementRaw === undefined || sha256(movementsValue) !== sha256(movementText)) {
        throw new Error('Read-back sha256 differs for movements');
      }

      pointer = {
        version,
        builtAt: new Date().toISOString(),
        registerRows: pieces.register.length,
        revokedCount: pieces.revoked.length,
        shardCount: SHARD_COUNT,
      };
      const pointerValue = encodeValue(pointer);

      let latest: SponsorStorePointer | null = null;
      const rawLatest = await redisRetry(() => client.get(currentPointerKey(prefix)));
      try {
        latest = parsePointer(rawLatest);
      } catch {
        latest = null;
      }
      const expireVersions = new Set<string>();
      if (previous && previous.version !== version) expireVersions.add(previous.version);
      if (latest && latest.version !== version) expireVersions.add(latest.version);
      const oldKeys = [...expireVersions].flatMap(v => Object.values(versionKeys(prefix, v)));

      const tx = client.multi();
      if (prefix) {
        // A preview copy cleans itself up; only the live copy is kept for good.
        for (const key of newKeys) tx.expire(key, PREVIEW_TTL_S);
        tx.set(currentPointerKey(prefix), pointerValue, { ex: PREVIEW_TTL_S });
      } else {
        for (const key of newKeys) tx.persist(key);
        tx.set(currentPointerKey(prefix), pointerValue);
      }
      for (const key of oldKeys) tx.expire(key, OLD_KEY_TTL_S);
      const result = await tx.exec();
      if (Array.isArray(result)) {
        for (const entry of result) {
          if (entry && typeof entry === 'object' && 'error' in entry && (entry as any).error) {
            throw new Error(`Transaction failed: ${(entry as any).error}`);
          }
        }
      }

      return { ...pointer, bytes: totalBytes };
    } catch (err) {
      let currentVersion: string | null = null;
      let pointerReadFailed = false;
      try {
        const rawCurrent = await redisRetry(() => client.get(currentPointerKey(prefix)));
        if (rawCurrent !== null && rawCurrent !== undefined) {
          try {
            currentVersion = parsePointer(rawCurrent)?.version ?? null;
          } catch {
            pointerReadFailed = true;
          }
        }
      } catch {
        pointerReadFailed = true;
      }

      if (!pointerReadFailed && currentVersion === version) {
        const published: SponsorStorePointer = pointer ?? {
          version,
          builtAt: new Date().toISOString(),
          registerRows: pieces.register.length,
          revokedCount: pieces.revoked.length,
          shardCount: SHARD_COUNT,
        };
        return { ...published, bytes: totalBytes };
      }

      throw err;
    }
  } finally {
    if (locked) {
      await releasePublishLock(client, lockKey, lockValue);
    }
  }
}

// ─── reader ──────────────────────────────────────────────────────────────────

interface PointerState {
  targetPrefix: string;
  prefix: string;
  pointer: SponsorStorePointer | null;
  fetchedAt: number;
}

let pointerState: PointerState | null = null;
let decodedVersionKey: string | null = null;
const shardCache = new Map<string, StoreShard>();
const namesCache = new Map<string, StoreNamesField>();
const firstCache = new Map<string, SponsorDirectoryResponse>();
let directoryRowsCache: { rows: DirectoryRow[]; mapGeneratedAt: string } | null = null;
let movementsCache: SponsorMovements | null = null;

function getReadTarget(): SponsorStoreTarget | null {
  const getter = (cache as any).getSponsorStoreClient;
  if (typeof getter !== 'function') return null;
  try {
    return getter('read');
  } catch {
    return null;
  }
}

function clearDecoded(): void {
  decodedVersionKey = null;
  shardCache.clear();
  namesCache.clear();
  firstCache.clear();
  directoryRowsCache = null;
  movementsCache = null;
}

function ensureDecodedVersion(prefix: string, version: string): void {
  const key = `${prefix}\u0000${version}`;
  if (decodedVersionKey !== key) {
    decodedVersionKey = key;
    shardCache.clear();
    namesCache.clear();
    firstCache.clear();
    directoryRowsCache = null;
    movementsCache = null;
  }
}

function isDecodedVersion(prefix: string, version: string): boolean {
  return decodedVersionKey === `${prefix}\u0000${version}`;
}

async function fetchPointer(
  target: SponsorStoreTarget
): Promise<{ pointer: SponsorStorePointer | null; prefix: string }> {
  const raw = await redisRetry(() => target.client.get(currentPointerKey(target.prefix)));
  if (raw === null || raw === undefined) {
    if (target.prefix === 'preview:') {
      const shared = await redisRetry(() => target.client.get(currentPointerKey('')));
      if (shared === null || shared === undefined) return { pointer: null, prefix: '' };
      return { pointer: parsePointer(shared), prefix: '' };
    }
    return { pointer: null, prefix: target.prefix };
  }
  return { pointer: parsePointer(raw), prefix: target.prefix };
}

async function getActivePointer(
  force = false
): Promise<{ prefix: string; pointer: SponsorStorePointer } | null> {
  const target = getReadTarget();
  if (!target) return null;
  const now = Date.now();
  if (
    !force &&
    pointerState &&
    pointerState.targetPrefix === target.prefix &&
    now - pointerState.fetchedAt < POINTER_TTL_MS
  ) {
    if (!pointerState.pointer) return null;
    ensureDecodedVersion(pointerState.prefix, pointerState.pointer.version);
    return { prefix: pointerState.prefix, pointer: pointerState.pointer };
  }

  const fetched = await fetchPointer(target);
  pointerState = {
    targetPrefix: target.prefix,
    prefix: fetched.prefix,
    pointer: fetched.pointer,
    fetchedAt: now,
  };
  if (!fetched.pointer) {
    clearDecoded();
    return null;
  }
  ensureDecodedVersion(fetched.prefix, fetched.pointer.version);
  return { prefix: fetched.prefix, pointer: fetched.pointer };
}

export async function getSponsorStorePointer(
  options: { fresh?: boolean } = {}
): Promise<SponsorStorePointer | null> {
  const res = await getActivePointer(options.fresh === true);
  return res ? res.pointer : null;
}

async function readHashField(
  client: any,
  prefix: string,
  version: string,
  hash: 'shards' | 'names' | 'directory',
  field: string
): Promise<string | null> {
  const keys = versionKeys(prefix, version);
  const raw = await redisRetry(() => client.hget(keys[hash], field));
  if (raw === null || raw === undefined) return null;
  return typeof raw === 'string' ? raw : String(raw);
}

async function readHashFields(
  client: any,
  prefix: string,
  version: string,
  hash: 'shards' | 'names' | 'directory',
  fields: string[]
): Promise<(string | null)[]> {
  const keys = versionKeys(prefix, version);
  const raw = await redisRetry(() => client.hmget(keys[hash], ...fields));
  return hashValuesFromResponse(raw, fields);
}

async function readStringKey(
  client: any,
  prefix: string,
  version: string,
  keyName: 'movements'
): Promise<string | null> {
  const keys = versionKeys(prefix, version);
  const raw = await redisRetry(() => client.get(keys[keyName]));
  if (raw === null || raw === undefined) return null;
  return typeof raw === 'string' ? raw : String(raw);
}

async function readWithPointerRetry<T>(
  getter: (res: { prefix: string; pointer: SponsorStorePointer }) => Promise<T | null>,
  required: boolean
): Promise<T | null> {
  let res = await getActivePointer();
  if (!res) throw new SponsorStoreMissingPieceError('store is empty');
  let value = await getter(res);
  if (value !== null) return value;

  res = await getActivePointer(true);
  if (!res) throw new SponsorStoreMissingPieceError('pointer missing');
  value = await getter(res);
  if (value !== null) return value;
  if (!required) return null;
  throw new SponsorStoreMissingPieceError('piece missing');
}

export async function readShardForBase(base: string): Promise<StoreShard> {
  const field = String(shardIndexForBase(base));
  const value = await readWithPointerRetry(async res => {
    const cached = shardCache.get(field);
    if (cached) return cached;
    const client = getReadTarget()?.client;
    if (!client) throw new SponsorStoreRedisError();
    const raw = await readHashField(client, res.prefix, res.pointer.version, 'shards', field);
    if (raw === null) return null;
    const decoded = decodeShard(decodeValue<EncodedShard>(raw));
    if (isDecodedVersion(res.prefix, res.pointer.version)) {
      if (shardCache.size >= SHARD_CACHE_LIMIT) shardCache.clear();
      shardCache.set(field, decoded);
    }
    return decoded;
  }, true);
  return value as StoreShard;
}

export async function readNamesForChars(chars: string[]): Promise<{
  active: StoreNameEntry[];
  removed: StoreNameEntry[];
}> {
  const unique = [...new Set(chars)].filter(ch => ch.length === 1 && NAMES_CHARS.includes(ch));
  if (unique.length === 0) return { active: [], removed: [] };
  const fields = await readWithPointerRetry(async res => {
    const cachedFields = new Map<string, StoreNamesField>();
    const missing: string[] = [];
    for (const ch of unique) {
      const cached = namesCache.get(ch);
      if (cached) cachedFields.set(ch, cached);
      else missing.push(ch);
    }
    const fetched = new Map<string, StoreNamesField>();
    if (missing.length > 0) {
      const client = getReadTarget()?.client;
      if (!client) throw new SponsorStoreRedisError();
      const raws = await readHashFields(client, res.prefix, res.pointer.version, 'names', missing);
      for (let i = 0; i < missing.length; i++) {
        const raw = raws[i];
        if (raw === null) return null;
        fetched.set(missing[i], decodeNamesField(decodeValue<EncodedNamesField>(raw)));
      }
      if (isDecodedVersion(res.prefix, res.pointer.version)) {
        for (const [ch, value] of fetched) namesCache.set(ch, value);
      }
    }
    return unique.map(ch => cachedFields.get(ch) ?? fetched.get(ch)!);
  }, true);

  const activeByIndex = new Map<number, StoreNameEntry>();
  const removedByIndex = new Map<number, StoreNameEntry>();
  for (const field of fields as StoreNamesField[]) {
    for (const entry of field.active) {
      if (!activeByIndex.has(entry.index)) activeByIndex.set(entry.index, entry);
    }
    for (const entry of field.removed) {
      if (!removedByIndex.has(entry.index)) removedByIndex.set(entry.index, entry);
    }
  }
  const active = [...activeByIndex.values()].sort((a, b) => a.index - b.index);
  const removed = [...removedByIndex.values()].sort((a, b) => a.index - b.index);
  return { active, removed };
}

export async function readDirectoryRows(): Promise<{
  rows: DirectoryRow[];
  mapGeneratedAt: string;
}> {
  const value = await readWithPointerRetry(async res => {
    if (directoryRowsCache) return directoryRowsCache;
    const client = getReadTarget()?.client;
    if (!client) throw new SponsorStoreRedisError();
    const metaRaw = await readHashField(client, res.prefix, res.pointer.version, 'directory', 'meta');
    if (metaRaw === null) return null;
    const meta = decodeValue<{ parts: number; mapGeneratedAt: string }>(metaRaw);
    if (!meta || typeof meta.parts !== 'number' || meta.parts < 1) {
      throw new SponsorStoreError('directory meta is invalid');
    }
    const partFields = Array.from({ length: meta.parts }, (_, i) => `rows:${i}`);
    const chunks: string[] = new Array(meta.parts);
    const groups: { start: number; fields: string[] }[] = [];
    for (let i = 0; i < partFields.length; i += DIRECTORY_PART_GROUP_SIZE) {
      groups.push({
        start: i,
        fields: partFields.slice(i, i + DIRECTORY_PART_GROUP_SIZE),
      });
    }
    const results = await Promise.all(
      groups.map(async group => ({
        group,
        values: await readHashFields(
          client,
          res.prefix,
          res.pointer.version,
          'directory',
          group.fields
        ),
      }))
    );
    for (const { group, values } of results) {
      for (let i = 0; i < group.fields.length; i++) {
        const part = values[i];
        if (part === null) return null;
        chunks[group.start + i] = part;
      }
    }
    const encoded = decodeValue<EncodedDirectoryRows>(chunks.join(''));
    const result = { rows: decodeDirectoryRows(encoded), mapGeneratedAt: meta.mapGeneratedAt };
    if (isDecodedVersion(res.prefix, res.pointer.version)) {
      directoryRowsCache = result;
    }
    return result;
  }, true);
  return value as { rows: DirectoryRow[]; mapGeneratedAt: string };
}

export async function readDirectoryFirst(
  industry: string,
  route: string
): Promise<SponsorDirectoryResponse | null> {
  const field = `first:${industry}|${route}`;
  const readFirst = async (name: string): Promise<SponsorDirectoryResponse | null> => {
    return readWithPointerRetry(async res => {
      const cached = firstCache.get(name);
      if (cached) return cached;
      const client = getReadTarget()?.client;
      if (!client) throw new SponsorStoreRedisError();
      const raw = await readHashField(client, res.prefix, res.pointer.version, 'directory', name);
      if (raw === null) return null;
      const decoded = decodeValue<SponsorDirectoryResponse>(raw);
      if (isDecodedVersion(res.prefix, res.pointer.version)) {
        firstCache.set(name, decoded);
      }
      return decoded;
    }, false);
  };

  const direct = await readFirst(field);
  if (direct) return direct;

  // Only an arbitrary route with no precomputed first view may legitimately
  // lack its own field; every other missing field is a broken store.
  if (industry !== 'all' || route === 'all') {
    throw new SponsorStoreMissingPieceError('directory first view missing');
  }
  const all = await readFirst('first:all|all');
  if (!all) throw new SponsorStoreMissingPieceError('directory first view missing');
  if ((all.routes || []).some(r => r.id === route)) {
    throw new SponsorStoreMissingPieceError('directory first view missing');
  }
  return null;
}

export async function readMovements(): Promise<SponsorMovements> {
  const value = await readWithPointerRetry(async res => {
    if (movementsCache) return movementsCache;
    const client = getReadTarget()?.client;
    if (!client) throw new SponsorStoreRedisError();
    const raw = await readStringKey(client, res.prefix, res.pointer.version, 'movements');
    if (raw === null) return null;
    const decoded = decodeValue<SponsorMovements>(raw);
    if (isDecodedVersion(res.prefix, res.pointer.version)) {
      movementsCache = decoded;
    }
    return decoded;
  }, true);
  return value as SponsorMovements;
}
