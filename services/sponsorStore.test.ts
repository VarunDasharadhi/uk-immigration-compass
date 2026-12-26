import crypto from 'crypto';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

jest.mock('../data/sponsor-industry-map.json', () => ({
  generatedAt: '2026-01-01T00:00:00.000Z',
  sections: {},
  companies: {},
}), { virtual: true });

class FakeRedis {
  data = new Map<string, any>();
  ttls = new Map<string, number | null>();
  hsetCalls: { key: string; fields: Record<string, string>; bytes: number }[] = [];
  hsetCount = 0;
  failHsetCallNumber = -1;
  failHsetWhen: ((key: string, fields: Record<string, string>, callNumber: number) => boolean) | null = null;
  failGet = false;
  loseTransactionReply = false;
  tamperHmget: ((key: string, fields: string[], values: (string | null)[]) => (string | null)[]) | null = null;
  calls: { method: string; args: any[] }[] = [];
  constructor(public options?: any) {}

  resetCalls() {
    this.calls = [];
    this.hsetCalls = [];
  }
  private record(method: string, ...args: any[]) {
    this.calls.push({ method, args });
  }
  async get(key: string) {
    this.record('get', key);
    if (this.failGet) throw new Error('redis get down');
    const value = this.data.get(key);
    return typeof value === 'string' ? value : null;
  }
  async set(key: string, value: any, opts?: { ex?: number; nx?: boolean }) {
    this.record('set', key, value, opts);
    if (opts && opts.nx && this.data.has(key)) return null;
    this.data.set(key, String(value));
    this.ttls.set(key, opts && typeof opts.ex === 'number' ? opts.ex : null);
    return 'OK';
  }
  async del(...keys: string[]) {
    this.record('del', ...keys);
    let count = 0;
    for (const key of keys) {
      if (this.data.delete(key)) count++;
      this.ttls.delete(key);
    }
    return count;
  }
  async expire(key: string, seconds: number) {
    this.record('expire', key, seconds);
    if (!this.data.has(key)) return 0;
    this.ttls.set(key, seconds);
    return 1;
  }
  async persist(key: string) {
    this.record('persist', key);
    if (!this.data.has(key)) return 0;
    this.ttls.set(key, null);
    return 1;
  }
  async hset(key: string, fields: Record<string, string>) {
    this.hsetCount++;
    this.record('hset', key, fields);
    this.hsetCalls.push({ key, fields, bytes: Buffer.byteLength(JSON.stringify(fields), 'utf8') });
    if (this.hsetCount === this.failHsetCallNumber) throw new Error('hset failed halfway');
    if (this.failHsetWhen && this.failHsetWhen(key, fields, this.hsetCount)) {
      throw new Error('hset failed halfway');
    }
    const existing = this.data.get(key);
    const hash = existing && typeof existing === 'object' ? existing : {};
    Object.assign(hash, fields);
    this.data.set(key, hash);
    if (!this.ttls.has(key)) this.ttls.set(key, null);
    return Object.keys(fields).length;
  }
  async hget(key: string, field: string) {
    this.record('hget', key, field);
    const hash = this.data.get(key);
    if (!hash || typeof hash !== 'object') return null;
    return Object.prototype.hasOwnProperty.call(hash, field) ? hash[field] : null;
  }
  async hgetall(key: string) {
    this.record('hgetall', key);
    const hash = this.data.get(key);
    if (!hash || typeof hash !== 'object') return [];
    const obj: Record<string, string> = { ...hash };
    return Object.entries(obj).flat();
  }
  async hlen(key: string) {
    this.record('hlen', key);
    const hash = this.data.get(key);
    return hash && typeof hash === 'object' ? Object.keys(hash).length : 0;
  }
  async hmget(key: string, ...fields: string[]) {
    this.record('hmget', key, ...fields);
    const hash = this.data.get(key);
    let values: (string | null)[] = fields.map(field =>
      hash && typeof hash === 'object' && Object.prototype.hasOwnProperty.call(hash, field)
        ? hash[field]
        : null
    );
    if (this.tamperHmget) values = this.tamperHmget(key, fields, values);
    return values;
  }
  multi() {
    const ops: (() => Promise<any>)[] = [];
    const tx: any = {
      persist: (key: string) => { ops.push(() => this.persist(key)); return tx; },
      set: (key: string, value: any, options?: any) => { ops.push(() => this.set(key, value, options)); return tx; },
      expire: (key: string, seconds: number) => { ops.push(() => this.expire(key, seconds)); return tx; },
      exec: async () => {
        const results: any[] = [];
        for (const op of ops) results.push(await op());
        if (this.loseTransactionReply) throw new Error('transaction reply lost');
        return results;
      },
    };
    return tx;
  }
  async dbsize() {
    return this.data.size;
  }
}

function makeCacheDouble(
  storeMap: Map<string, any>,
  options: { target?: any; targets?: (mode: string) => any; getFresh?: boolean } = {}
) {
  const cache: any = {
    get: jest.fn(async (key: string) => storeMap.get(key)?.data),
    set: jest.fn(async (key: string, data: any) => {
      storeMap.set(key, { data, savedAt: Date.now() });
    }),
    setStrict: jest.fn(async (key: string, data: any) => {
      storeMap.set(key, { data, savedAt: Date.now() });
    }),
    setMany: jest.fn(async (entries: Record<string, any>) => {
      const now = Date.now();
      for (const [key, data] of Object.entries(entries)) storeMap.set(key, { data, savedAt: now });
    }),
    getFresh: jest.fn(async (key: string) => storeMap.get(key)?.data),
    has: jest.fn((key: string) => storeMap.has(key)),
    load: jest.fn(),
    ageMs: jest.fn((key: string) => {
      const entry = storeMap.get(key);
      return entry ? Date.now() - entry.savedAt : Infinity;
    }),
    getRedisClient: jest.fn().mockReturnValue(null),
  };
  if (options.targets) {
    cache.getSponsorStoreClient = jest.fn((mode: string) => options.targets!(mode));
  } else if (options.target) {
    cache.getSponsorStoreClient = jest.fn(() => options.target);
  }
  return cache;
}

function testBucketKey(company: string): string {
  const chars = company.toLowerCase().replace(/[^a-z0-9]/g, '');
  return chars.length >= 2 ? chars.slice(0, 2) : 'zz';
}

function seedOldLedger(storeMap: Map<string, any>, ledger: any[]): void {
  const buckets = new Map<string, string[]>();
  for (const record of ledger) {
    const key = `history-bucket:${testBucketKey(record.data.company)}`;
    const lines = buckets.get(key) || [];
    lines.push(JSON.stringify(record));
    buckets.set(key, lines);
  }
  for (const [key, lines] of buckets) {
    storeMap.set(key, { data: lines.join('\n'), savedAt: Date.now() });
  }
}

function csvFor(register: any[]): string {
  return [
    'Organisation Name,Town/City,Type & Rating,Route',
    ...register.map(r => `${r.name},${r.town ?? 'London'},${r.typeRating ?? 'Worker (A rating)'},${r.route ?? 'Skilled Worker'}`),
  ].join('\n');
}

function makeRegisterFetch(register: any[], ledger: any[] = []) {
  const csv = csvFor(register);
  const buckets = new Map<string, string[]>();
  for (const record of ledger) {
    const key = testBucketKey(record.data.company);
    const lines = buckets.get(key) || [];
    lines.push(JSON.stringify(record));
    buckets.set(key, lines);
  }
  return jest.fn(async (url: any) => {
    const target = String(url);
    if (target.includes('register-of-licensed-sponsors-workers')) {
      return { ok: true, status: 200, text: async () => '<a href="https://assets.publishing.service.gov.uk/test.csv">CSV</a>' };
    }
    if (target.includes('assets.publishing.service.gov.uk/test.csv')) {
      return { ok: true, status: 200, text: async () => csv };
    }
    if (target.includes('res.licensed-sponsors-uk.com/history/')) {
      const prefix = target.split('/history/')[1].replace('.txt', '');
      const text = buckets.get(prefix);
      if (text !== undefined) return { ok: true, status: 200, text: async () => text };
      return { ok: false, status: 404, text: async () => '' };
    }
    return { ok: false, status: 404, text: async () => '' };
  });
}

const REGISTER = [
  { name: 'Tesco Stores Limited', town: 'Welwyn Garden City', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'Tesco Stores Limited', town: 'Welwyn Garden City', typeRating: 'Worker (A rating)', route: 'Graduate Trainee' },
  { name: 'Deloitte LLP', town: 'London', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: '3M UK PLC', town: 'Bracknell', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: '24 Store Limited', town: 'Leeds', typeRating: 'Worker (B rating)', route: 'Skilled Worker' },
  { name: 'BT Group PLC', town: 'London', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'The University of Manchester', town: 'Manchester', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'Café Services Ltd', town: 'Leeds', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'Acme Ltd t/a Smith Solutions', town: 'Leeds', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'Acme Ltd', town: 'Leeds', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'Acme Limited', town: 'Bristol', typeRating: 'Worker (B rating)', route: 'Skilled Worker' },
  { name: 'Riverside Practice', town: 'Bristol', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
  { name: 'Riverside Practice', town: 'Leeds', typeRating: 'Worker (A rating)', route: 'Student' },
  { name: 'Northern Care Ltd', town: 'Leeds', typeRating: 'Worker (A rating)', route: 'Student' },
  { name: 'New Sponsor Ltd', town: 'Hull', typeRating: 'Worker (A rating)', route: 'Seasonal Worker' },
  ...Array.from({ length: 45 }, (_, i) => ({
    name: `Filler Company ${String(i + 1).padStart(2, '0')} Ltd`,
    town: i % 2 === 0 ? 'Leeds' : 'Bristol',
    typeRating: i % 3 === 0 ? 'Temporary Worker (B rating)' : 'Worker (A rating)',
    route: i % 2 === 0 ? 'Skilled Worker' : 'Student',
  })),
];

const LEDGER = [
  { date: '2026-01-10', type: 'added', data: { company: 'Deloitte LLP', city: 'London', tiers: ['Skilled Worker - Skilled Worker'] } },
  { date: '2026-12-22', type: 'removed', data: { company: 'Gone Sponsor Limited', city: 'Bristol', tiers: ['Skilled Worker - Skilled Worker'] } },
  { date: '2026-12-22', type: 'removed', data: { company: 'The Old Firm Ltd', city: 'Leeds', tiers: ['Student - Student'] } },
  { date: '2026-12-22', type: 'added', data: { company: 'New Sponsor Ltd', city: 'Hull', tiers: ['Seasonal Worker - Seasonal Worker'] } },
];

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  jest.dontMock('@upstash/redis');
  jest.dontMock('./cache.js');
});

async function setupToday(register = REGISTER, ledger = LEDGER) {
  jest.resetModules();
  const storeMap = new Map<string, any>();
  seedOldLedger(storeMap, ledger);
  storeMap.set('history-buckets-primed-at', { data: Date.now(), savedAt: Date.now() });
  const cache = makeCacheDouble(storeMap);
  jest.doMock('./cache.js', () => cache);
  global.fetch = makeRegisterFetch(register, ledger) as unknown as typeof fetch;
  const ai = await import('./aiService.js');
  const directory = await import('./sponsorDirectory.js');
  await ai.refreshSponsorRegister();
  await ai.ensureSponsorDataLoaded();
  return { ai, directory, cache, storeMap };
}

async function setupStore(options: { fake?: FakeRedis; withStoreClient?: boolean; empty?: boolean } = {}) {
  jest.resetModules();
  const fake = options.fake ?? new FakeRedis();
  const storeMap = new Map<string, any>();
  seedOldLedger(storeMap, LEDGER);
  storeMap.set('history-buckets-primed-at', { data: Date.now(), savedAt: Date.now() });
  const target = { client: fake, prefix: '' };
  const cache = makeCacheDouble(storeMap, {
    targets: () => (options.withStoreClient === false ? null : target),
  });
  jest.doMock('./cache.js', () => cache);
  global.fetch = makeRegisterFetch(REGISTER, LEDGER) as unknown as typeof fetch;
  const ai = await import('./aiService.js');
  const directory = await import('./sponsorDirectory.js');
  const publishers = await import('./publishSponsors.js');
  const store = await import('./sponsorStore.js');
  if (!options.empty) {
    await ai.refreshSponsorRegister();
    await ai.ensureSponsorDataLoaded();
    await publishers.publishSponsorStore({ minRegisterRows: 1 });
  }
  return { ai, directory, cache, storeMap, fake, target, publishers, store };
}

function minimalPieces(registerCount = 1, movementDate = '2026-12-22') {
  return {
    register: Array.from({ length: registerCount }, (_, i) => ({
      name: `Company ${i} Ltd`,
      town: 'Leeds',
      typeRating: 'Worker (A rating)',
      route: 'Skilled Worker',
    })),
    revoked: [],
    ledger: [],
    movements: {
      date: movementDate,
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Company 0 Ltd', town: 'Leeds', type: 'added' as const, date: movementDate }],
    },
    directory: { rows: [], first: {}, mapGeneratedAt: '2026-01-01T00:00:00.000Z' },
  };
}

describe('sponsor store answers match today exactly', () => {
  it('1 checkSponsor is deep-equal on store and today paths', async () => {
    const queries: [string, string?][] = [
      ['Tesco Stores Limited'],
      ['Tesco Stores Ltd'],
      ['Deloitte'],
      ['Deloitte Consulting Ltd'],
      ['Gone Sponsor Ltd'],
      ['The Old Firm Limited'],
      ['Riverside Practice'],
      ['Riverside Practice', 'Leeds'],
      ['Riverside Practice', 'Bristol'],
      ['Riverside Practice', 'Glasgow'],
      ['Smith Solutions'],
      ['Acme Ltd t/a Smith Solutions'],
      ['Acme Ltd'],
      ['Acme'],
      ['3M'],
      ['3M UK PLC'],
      ['24 Store'],
      ['24 Store Limited'],
      ['BT'],
      ['University of Manchester'],
      ['The University of Manchester'],
      ['Cafe Services Ltd'],
      ['Café Services Ltd'],
      ['Deloite'],
      ['Tescoo'],
      ['is tesco a real company?'],
      ['does Deloitte sponsor visas?'],
      ['check Acme Ltd please'],
      ['Services Ltd'],
      ['Northern Care Ltd', 'Leeds'],
      ['Northern Care Ltd', 'Bristol'],
      ['Offshore Bank of Nowhere Ltd'],
    ];

    const today = await setupToday();
    const todayResults = [];
    for (const [name, town] of queries) {
      todayResults.push(await today.ai.checkSponsor(name, town));
    }
    const todayMovements = await today.ai.getRecentSponsorMovements();

    const stored = await setupStore();
    const storeResults = [];
    for (const [name, town] of queries) {
      storeResults.push(await stored.ai.checkSponsor(name, town));
    }
    const storeMovements = await stored.ai.getRecentSponsorMovements();

    expect(storeResults).toEqual(todayResults);
    expect(storeMovements).toEqual(todayMovements);
  });

  it('2 queryDirectory and movements are deep-equal on store and today paths', async () => {
    const today = await setupToday();
    const todayAll = today.directory.queryDirectory({ industry: 'all', route: 'all', q: '', page: 1, pageSize: 24 });
    const routeId = todayAll.routes.find(r => r.id !== 'all')!.id;
    const total = todayAll.total;
    const paramsList: any[] = [
      { industry: 'all', route: 'all', q: '', page: 1, pageSize: 24 },
      { industry: 'J', route: 'all', q: '', page: 1, pageSize: 24 },
      { industry: 'unknown', route: 'all', q: '', page: 1, pageSize: 24 },
      { industry: 'all', route: routeId, q: '', page: 1, pageSize: 24 },
      { industry: 'all', route: 'all', q: '', page: 2, pageSize: 10 },
      { industry: 'all', route: 'all', q: 'leeds', page: 1, pageSize: 24 },
      { industry: 'all', route: 'all', q: 'riverside', page: 1, pageSize: 5 },
      { industry: 'unknown', route: routeId, q: '', page: 1, pageSize: 24 },
      { industry: 'all', route: 'Not A Real Route', q: '', page: 1, pageSize: 24 },
      { industry: 'all', route: 'all', q: '', page: 1, pageSize: 24 },
    ];
    const todayDirectory = paramsList.map(p => today.directory.queryDirectory(p));
    expect(total).toBeGreaterThan(24);
    const todayMovements = await today.ai.getRecentSponsorMovements();

    const stored = await setupStore();
    const storeDirectory = [];
    for (const p of paramsList) {
      storeDirectory.push(await stored.directory.queryDirectoryFromStore(p));
    }
    const storeMovements = await stored.ai.getRecentSponsorMovements();

    expect(storeDirectory).toEqual(todayDirectory);
    expect(storeMovements).toEqual(todayMovements);
  });

  it('16 a new version is picked up after the 60 second pointer cache expires', async () => {
    jest.resetModules();
    let now = 100_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const first = await store.publishStore(
      target,
      minimalPieces(2, '2026-12-22'),
      { minRegisterRows: 1 }
    );
    expect((await store.readMovements()).date).toBe('2026-12-22');

    const second = await store.publishStore(
      target,
      minimalPieces(2, '2026-12-23'),
      { minRegisterRows: 1 }
    );
    expect(second.version).not.toBe(first.version);
    expect((await store.getSponsorStorePointer())?.version).toBe(first.version);
    expect((await store.readMovements()).date).toBe('2026-12-22');

    now += 61_000;
    expect((await store.getSponsorStorePointer())?.version).toBe(second.version);
    expect((await store.readMovements()).date).toBe('2026-12-23');
  });

  it('7 Redis failing gives the unavailable message and never downloads', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    fake.failGet = true;
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    const ai = await import('./aiService.js');
    await expect(ai.checkSponsor('Tesco Stores Limited')).rejects.toThrow(
      'We could not load the sponsor register just now. Please try again shortly.'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('8 an empty store falls back to the old path', async () => {
    const setup = await setupStore({ empty: true });
    const fetchMock = jest.fn(makeRegisterFetch(REGISTER, LEDGER));
    global.fetch = fetchMock as unknown as typeof fetch;
    const result = await setup.ai.checkSponsor('Tesco Stores Limited');
    expect(result.status).toBe('Licensed');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('9 with a store there is no fetch, no history bucket read and no old sponsor cache', async () => {
    const setup = await setupStore();
    setup.cache.get.mockClear();
    setup.cache.set.mockClear();
    setup.fake.resetCalls();
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    await setup.ai.checkSponsor('Tesco Stores Limited');
    await setup.ai.checkSponsor('Gone Sponsor Ltd');
    await setup.ai.getRecentSponsorMovements();
    await setup.directory.queryDirectoryFromStore({ industry: 'all', route: 'all', page: 1, pageSize: 24 });
    await setup.ai.getSponsorDataStamp();

    expect(fetchSpy).not.toHaveBeenCalled();
    const oldCacheKeys = [...setup.cache.get.mock.calls, ...setup.cache.set.mock.calls]
      .map(call => String(call[0]))
      .filter(key => key.startsWith('sponsor:v6:') || key.startsWith('history-bucket:'));
    expect(oldCacheKeys).toEqual([]);
    const historyReads = setup.fake.calls.filter(call =>
      ['hmget', 'hget', 'get'].includes(call.method) && String(call.args[0]).startsWith('history-')
    );
    expect(historyReads).toEqual([]);
  });
});

describe('sponsor store writer safety and encoding', () => {
  it('3 a write that fails halfway leaves the old pointer and answers unchanged', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });
    const oldPointer = await store.getSponsorStorePointer({ fresh: true });
    expect(oldPointer).not.toBeNull();

    fake.failHsetCallNumber = fake.hsetCount + 2;
    await expect(
      store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 })
    ).rejects.toThrow(/hset failed halfway/);

    const pointerAfter = await store.getSponsorStorePointer({ fresh: true });
    expect(pointerAfter?.version).toBe(oldPointer!.version);
    jest.resetModules();
    jest.doMock('./cache.js', () => cache);
    const storeAgain = await import('./sponsorStore.js');
    expect((await storeAgain.readMovements()).date).toBe('2026-12-22');
  });

  it('4 a read-back difference refuses the switch and keeps the old pointer', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });
    const oldPointer = await store.getSponsorStorePointer({ fresh: true });

    fake.tamperHmget = (key, _fields, values) => {
      if (key.includes(':shards')) {
        const first = values.findIndex(value => value !== null);
        if (first >= 0) values[first] = `${values[first]}x`;
      }
      return values;
    };
    await expect(
      store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 })
    ).rejects.toThrow(/Read-back sha256 differs/);

    const pointerAfter = await store.getSponsorStorePointer({ fresh: true });
    expect(pointerAfter?.version).toBe(oldPointer!.version);
  });

  it('2 a lost transaction reply whose pointer names the new version returns normally and keeps the new keys', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const first = await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });

    fake.loseTransactionReply = true;
    const result = await store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 });

    expect(result.version).not.toBe(first.version);
    const pointerAfter = await store.getSponsorStorePointer({ fresh: true });
    expect(pointerAfter?.version).toBe(result.version);
    const newKeys = [...fake.data.keys()].filter(key => key.includes(result.version));
    expect(newKeys.length).toBe(4);
  });

  it('2 a lost transaction reply with an unreadable pointer deletes no new keys', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const originalGet = fake.get.bind(fake);
    let pointerGets = 0;
    fake.get = async (key: string) => {
      if (key.endsWith(':current')) {
        pointerGets++;
        if (pointerGets > 2) throw new Error('redis get down');
      }
      return originalGet(key);
    };
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');

    fake.loseTransactionReply = true;
    await expect(
      store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 })
    ).rejects.toThrow(/transaction reply lost/);

    const deletedKeys = fake.calls
      .filter(call => call.method === 'del')
      .flatMap(call => call.args.map(String));
    expect(deletedKeys.filter(key => key !== 'sponsor-store:v1:lock')).toEqual([]);
    const versionKeys = [...fake.data.keys()].filter(
      key => key.startsWith('sponsor-store:v1:') && !key.endsWith(':current') && !key.endsWith(':lock')
    );
    expect(versionKeys.length).toBe(4);
  });

  it('4 a lost transaction reply followed by an old pointer read deletes nothing', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const first = await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });
    const pointerKey = store.currentPointerKey('');
    const oldRaw = fake.data.get(pointerKey);
    fake.resetCalls();

    let pointerGets = 0;
    const originalGet = fake.get.bind(fake);
    fake.get = async (key: string) => {
      if (key === pointerKey) {
        pointerGets++;
        if (pointerGets === 3) return oldRaw;
      }
      return originalGet(key);
    };
    fake.loseTransactionReply = true;
    await expect(
      store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 })
    ).rejects.toThrow(/transaction reply lost/);

    const newKeys = [...fake.data.keys()].filter(
      key =>
        key.startsWith('sponsor-store:v1:') &&
        !key.endsWith(':current') &&
        !key.endsWith(':lock') &&
        !key.includes(first.version)
    );
    expect(newKeys.length).toBe(4);
    const deletedKeys = fake.calls
      .filter(call => call.method === 'del')
      .flatMap(call => call.args.map(String));
    expect(deletedKeys).toEqual(['sponsor-store:v1:lock']);
  });

  it('5 a failure on a second HSET batch leaves the key with its expiry', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const pieces = minimalPieces(2);
    const first: Record<string, any> = {};
    for (let i = 0; i < 10; i++) {
      first[`big|${i}`] = { items: [crypto.randomBytes(600_000).toString('base64')] } as any;
    }
    (pieces as any).directory.first = first;
    let directoryHsets = 0;
    fake.failHsetWhen = key => {
      if (!key.endsWith(':directory')) return false;
      directoryHsets++;
      return directoryHsets === 2;
    };
    await expect(store.publishStore(target, pieces, { minRegisterRows: 1 })).rejects.toThrow(
      /hset failed halfway/
    );
    const directoryKey = [...fake.data.keys()].find(key => key.endsWith(':directory'));
    expect(directoryKey).toBeDefined();
    expect(fake.ttls.get(directoryKey!)).toBe(24 * 60 * 60);
  });

  it('6 concurrent publishes have one winner and expiry covers every key the pointer does not name', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });

    const results = await Promise.allSettled([
      store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 }),
      store.publishStore(target, minimalPieces(2, '2026-12-24'), { minRegisterRows: 1 }),
    ]);
    const fulfilled = results.filter(
      (result): result is PromiseFulfilledResult<any> => result.status === 'fulfilled'
    );
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.message).toBe('Another sponsor publish is running');

    const pointer = await store.getSponsorStorePointer({ fresh: true });
    expect(pointer?.version).toBe(fulfilled[0].value.version);
    expect(fake.data.has('sponsor-store:v1:lock')).toBe(false);
    const storeKeys = [...fake.data.keys()].filter(
      key => key.startsWith('sponsor-store:v1:') && !key.endsWith(':current')
    );
    expect(storeKeys.length).toBe(8);
    for (const key of storeKeys) {
      if (key.includes(pointer!.version)) {
        expect(fake.ttls.get(key)).toBeNull();
      } else {
        expect(fake.ttls.get(key)).toBe(3600);
      }
    }
  });

  it('8 a malformed stored pointer is treated as no previous version by publish, while readers still fail', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const pointerKey = store.currentPointerKey('');
    fake.data.set(pointerKey, '{not a pointer');

    const result = await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });
    expect((await store.getSponsorStorePointer({ fresh: true }))?.version).toBe(result.version);

    fake.data.set(pointerKey, '{not a pointer');
    await expect(store.getSponsorStorePointer({ fresh: true })).rejects.toThrow('Redis failed');
  });

  it('17 read-back uses HLEN and HMGET batches of at most 4 MB', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const pieces = minimalPieces(2);
    const first: Record<string, any> = {};
    for (let i = 0; i < 10; i++) {
      first[`big|${i}`] = { items: [crypto.randomBytes(600_000).toString('base64')] } as any;
    }
    (pieces as any).directory.first = first;

    const result = await store.publishStore(target, pieces, { minRegisterRows: 1 });
    const directoryKey = [...fake.data.keys()].find(
      key => key.includes(result.version) && key.endsWith(':directory')
    )!;
    const storedHash = fake.data.get(directoryKey);
    const directoryHmgets = fake.calls.filter(
      call => call.method === 'hmget' && call.args[0] === directoryKey
    );
    expect(directoryHmgets.length).toBeGreaterThan(1);
    for (const call of directoryHmgets) {
      const fields = call.args.slice(1) as string[];
      const expectedBytes = fields.reduce(
        (sum, field) => sum + Buffer.byteLength(String(storedHash[field]), 'utf8'),
        0
      );
      expect(expectedBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    expect(fake.calls.some(call => call.method === 'hlen' && call.args[0] === directoryKey)).toBe(true);
    expect(fake.calls.some(call => call.method === 'hgetall')).toBe(false);
  });

  it('5 a register 20 percent smaller is refused and the old pointer stays', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const first = await store.publishStore(target, minimalPieces(100, '2026-12-22'), { minRegisterRows: 1 });
    await expect(
      store.publishStore(target, minimalPieces(79, '2026-12-23'), { minRegisterRows: 1 })
    ).rejects.toThrow(/fell more than 20 percent/);
    expect((await store.getSponsorStorePointer({ fresh: true }))?.version).toBe(first.version);
  });

  it('6 old version keys get an expiry and new version keys have none', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const first = await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });
    const firstKeys = [...fake.data.keys()].filter(k => k.includes(first.version));
    expect(firstKeys.length).toBe(4);
    for (const key of firstKeys) expect(fake.ttls.get(key)).toBeNull();

    const second = await store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 });
    const secondKeys = [...fake.data.keys()].filter(k => k.includes(second.version));
    expect(secondKeys.length).toBe(4);
    for (const key of firstKeys) expect(fake.ttls.get(key)).toBe(3600);
    for (const key of secondKeys) expect(fake.ttls.get(key)).toBeNull();
  });

  it('6 a preview copy expires by itself after a week, also after a second publish', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: 'preview:' };
    jest.doMock('./cache.js', () => makeCacheDouble(new Map(), { targets: () => target }));
    const store = await import('./sponsorStore.js');
    const setOptions: any[] = [];
    const realSet = fake.set.bind(fake) as (...args: any[]) => Promise<any>;
    fake.set = (async (...args: any[]) => { setOptions.push(args); return realSet(...args); }) as any;
    const first = await store.publishStore(target, minimalPieces(2, '2026-12-22'), { minRegisterRows: 1 });
    const keys = [...fake.data.keys()].filter(k => k.includes(first.version));
    expect(keys.length).toBe(4);
    for (const key of keys) expect(fake.ttls.get(key)).toBe(7 * 24 * 3600);
    const pointerWrite = setOptions.find(args => args[0] === store.currentPointerKey('preview:'));
    expect(pointerWrite[2]).toEqual({ ex: 7 * 24 * 3600 });
  });

  it('10 preview never writes without FILL_PREVIEW_STORE, and then only preview keys', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.KV_REST_API_URL = 'https://redis.example';
    process.env.KV_REST_API_TOKEN = 'write-token-value';
    process.env.KV_REST_API_READ_ONLY_TOKEN = 'read-only-token-value';
    delete process.env.FILL_PREVIEW_STORE;

    const fake = new FakeRedis();
    const ctorCalls: any[] = [];
    const FakeCtor = jest.fn().mockImplementation((opts: any) => {
      ctorCalls.push(opts);
      return fake;
    });
    jest.doMock('@upstash/redis', () => ({ Redis: FakeCtor }));
    jest.resetModules();
    jest.dontMock('./cache.js');
    const cache = await import('./cache.js');
    expect(cache.getSponsorStoreClient('write')).toBeNull();
    const readTarget = cache.getSponsorStoreClient('read');
    expect(readTarget?.prefix).toBe('preview:');
    expect(fake.data.size).toBe(0);

    process.env.FILL_PREVIEW_STORE = '1';
    ctorCalls.length = 0;
    fake.data.clear();
    fake.ttls.clear();
    jest.resetModules();
    const cacheWithFlag = await import('./cache.js');
    const writeTarget = cacheWithFlag.getSponsorStoreClient('write');
    expect(writeTarget?.prefix).toBe('preview:');
    expect(ctorCalls.some(opts => opts.token === 'write-token-value')).toBe(true);
    expect(ctorCalls.find(opts => opts.token === 'write-token-value')).toMatchObject({
      automaticDeserialization: false,
      responseEncoding: false,
    });

    const store = await import('./sponsorStore.js');
    await store.publishStore(writeTarget!, minimalPieces(1), { minRegisterRows: 1 });
    expect(fake.data.size).toBeGreaterThan(0);
    for (const key of fake.data.keys()) expect(key.startsWith('preview:')).toBe(true);
  });

  it('13 HSET batches stay below 4 MB', async () => {
    jest.resetModules();
    jest.dontMock('./cache.js');
    const fake = new FakeRedis();
    const cache = makeCacheDouble(new Map());
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const chunk = 'a'.repeat(1_500_000);
    await store.hsetBatched(fake, 'big-hash', {
      a: chunk,
      b: chunk,
      c: chunk,
      d: chunk,
    });
    expect(fake.hsetCalls.length).toBeGreaterThan(1);
    for (const call of fake.hsetCalls) {
      expect(call.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
  });
});


describe('sponsor store reader caching and batching', () => {
  it('4 a delayed read from an older version never enters the new version cache', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const makePieces = (town: string) => ({
      register: [{ name: 'Alpha One Ltd', town, typeRating: 'Worker (A rating)', route: 'Skilled Worker' }],
      revoked: [],
      ledger: [],
      movements: minimalPieces(1).movements,
      directory: { rows: [], first: {}, mapGeneratedAt: '2026-01-01T00:00:00.000Z' },
    });
    const first = await store.publishStore(target, makePieces('Leeds'), { minRegisterRows: 1 });
    await store.getSponsorStorePointer({ fresh: true });
    const base = 'alpha one';
    const field = String(store.shardIndexForBase(base));
    const shardKey = [...fake.data.keys()].find(
      key => key.includes(first.version) && key.endsWith(':shards')
    )!;
    let releaseOld!: () => void;
    const gate = new Promise<void>(resolve => { releaseOld = resolve; });
    let delayed = false;
    const originalHget = fake.hget.bind(fake);
    fake.hget = async (key: string, name: string) => {
      if (!delayed && key === shardKey && name === field) {
        delayed = true;
        const value = await originalHget(key, name);
        await gate;
        return value;
      }
      return originalHget(key, name);
    };

    const oldRead = store.readShardForBase(base);
    for (let i = 0; i < 100 && !delayed; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(delayed).toBe(true);

    await store.publishStore(target, makePieces('Bristol'), { minRegisterRows: 1 });
    await store.getSponsorStorePointer({ fresh: true });
    const currentRead = await store.readShardForBase(base);
    expect(currentRead.rows[0].town).toBe('Bristol');

    releaseOld();
    const oldResult = await oldRead;
    expect(oldResult.rows[0].town).toBe('Leeds');
    const after = await store.readShardForBase(base);
    expect(after.rows[0].town).toBe('Bristol');
  });

  it('6 readNamesForChars fetches all missing fields in one HMGET', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    await store.publishStore(target, minimalPieces(2), { minRegisterRows: 1 });
    fake.resetCalls();

    await store.readNamesForChars(['a', 'b', 'c']);

    const namesHmgets = fake.calls.filter(
      call => call.method === 'hmget' && String(call.args[0]).endsWith(':names')
    );
    expect(namesHmgets.length).toBe(1);
    expect(namesHmgets[0].args.slice(1).sort()).toEqual(['a', 'b', 'c']);
    const namesHgets = fake.calls.filter(
      call => call.method === 'hget' && String(call.args[0]).endsWith(':names')
    );
    expect(namesHgets).toEqual([]);
  });

  it('6 readDirectoryRows fetches parts in parallel HMGETs of at most 4 and uses one for small rows', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const result = await store.publishStore(target, minimalPieces(1), { minRegisterRows: 1 });
    const directoryKey = [...fake.data.keys()].find(
      key => key.includes(result.version) && key.endsWith(':directory')
    )!;

    fake.resetCalls();
    const onePart = await store.readDirectoryRows();
    expect(onePart.rows).toEqual([]);
    const smallHmgets = fake.calls.filter(
      call => call.method === 'hmget' && call.args[0] === directoryKey
    );
    expect(smallHmgets.length).toBe(1);
    expect(smallHmgets[0].args.slice(1)).toEqual(['rows:0']);

    jest.resetModules();
    const fake2 = new FakeRedis();
    const target2 = { client: fake2, prefix: '' };
    const cache2 = makeCacheDouble(new Map(), { targets: () => target2 });
    jest.doMock('./cache.js', () => cache2);
    const store2 = await import('./sponsorStore.js');
    const published = await store2.publishStore(target2, minimalPieces(1), { minRegisterRows: 1 });
    const directoryKey2 = [...fake2.data.keys()].find(
      key => key.includes(published.version) && key.endsWith(':directory')
    )!;
    const hash = fake2.data.get(directoryKey2);
    const encodedRows = store2.encodeValue({
      rt: [],
      gt: ['Grade A'],
      it: ['J'],
      lt: ['Public administration'],
      n: ['A Ltd'],
      t: ['Leeds'],
      r: [[]],
      g: [0],
      i: [0],
      l: [0],
    });
    const chunks: string[] = [];
    for (let i = 0; i < 6; i++) {
      const start = Math.floor((i * encodedRows.length) / 6);
      const end = Math.floor(((i + 1) * encodedRows.length) / 6);
      chunks.push(encodedRows.slice(start, end));
    }
    hash.meta = store2.encodeValue({ parts: 6, mapGeneratedAt: '2026-01-01T00:00:00.000Z' });
    chunks.forEach((chunk, i) => { hash[`rows:${i}`] = chunk; });
    fake2.resetCalls();

    const fiveParts = await store2.readDirectoryRows();
    expect(fiveParts.rows.map(row => row.name)).toEqual(['A Ltd']);
    const partHmgets = fake2.calls.filter(
      call => call.method === 'hmget' && call.args[0] === directoryKey2
    );
    expect(partHmgets.length).toBe(2);
    expect(partHmgets[0].args.slice(1)).toEqual(['rows:0', 'rows:1', 'rows:2', 'rows:3']);
    expect(partHmgets[1].args.slice(1)).toEqual(['rows:4', 'rows:5']);
  });

  it('7 names fields decode to the originals and prime canonicalName', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const { canonicalName } = await import('../utils/canonicalName.js');
    const pieces = {
      register: [
        { name: 'Alpha Active Ltd', town: 'Leeds', typeRating: 'Worker (A rating)', route: 'Skilled Worker' },
        { name: 'Beta Active Plc', town: 'Bristol', typeRating: 'Worker (A rating)', route: 'Student' },
      ],
      revoked: [
        { name: 'Gamma Removed Ltd', town: 'Hull', typeRating: 'Worker (B rating)', route: 'Seasonal Worker' },
      ],
      ledger: [],
      movements: minimalPieces(1).movements,
      directory: { rows: [], first: {}, mapGeneratedAt: '2026-01-01T00:00:00.000Z' },
    };
    const published = await store.publishStore(target, pieces, { minRegisterRows: 1 });
    const namesKey = [...fake.data.keys()].find(
      key => key.includes(published.version) && key.endsWith(':names')
    )!;
    const namesHash = fake.data.get(namesKey);
    const encoded = store.decodeValue<any>(namesHash.a);
    expect(typeof encoded.a.c).toBe('string');
    encoded.a.c = 'seeded alpha canonical';
    namesHash.a = store.encodeValue(encoded);

    const decoded = await store.readNamesForChars(['a', 'b', 'g']);
    expect(decoded.active).toEqual([
      { index: 0, name: 'Alpha Active Ltd', town: 'Leeds', route: 'Skilled Worker' },
      { index: 1, name: 'Beta Active Plc', town: 'Bristol', route: 'Student' },
    ]);
    expect(decoded.removed).toEqual([
      { index: 0, name: 'Gamma Removed Ltd', town: 'Hull', route: 'Seasonal Worker' },
    ]);
    expect(canonicalName('Alpha Active Ltd')).toBe('seeded alpha canonical');
    expect(canonicalName('Beta Active Plc')).toBe('beta active');
  });

  it('10 shardCache is limited to 300 shards and clears when full', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const published = await store.publishStore(target, minimalPieces(1), { minRegisterRows: 1 });
    await store.getSponsorStorePointer({ fresh: true });
    const shardsKey = [...fake.data.keys()].find(
      key => key.includes(published.version) && key.endsWith(':shards')
    )!;
    const hash = fake.data.get(shardsKey);
    const bases: string[] = [];
    const fields = new Set<number>();
    for (let i = 0; fields.size < 301; i++) {
      const base = `limit base ${i}`;
      const field = store.shardIndexForBase(base);
      if (fields.has(field)) continue;
      fields.add(field);
      bases.push(base);
      hash[String(field)] = store.encodeValue({ r: [], a: [], t: [], g: [], l: [] });
    }
    const firstField = String(store.shardIndexForBase(bases[0]));
    const readsOfFirst = () =>
      fake.calls.filter(
        call => call.method === 'hget' && call.args[0] === shardsKey && call.args[1] === firstField
      ).length;
    fake.resetCalls();

    for (const base of bases.slice(0, 300)) await store.readShardForBase(base);
    expect(readsOfFirst()).toBe(1);
    await store.readShardForBase(bases[0]);
    expect(readsOfFirst()).toBe(1);

    await store.readShardForBase(bases[300]);
    fake.resetCalls();
    await store.readShardForBase(bases[0]);
    expect(readsOfFirst()).toBe(1);
  });
});

describe('history compressed hash', () => {
  it('13 writes all 1296 buckets compressed in HSET batches below 4 MB and writes the marker only after success', async () => {
    jest.resetModules();
    const consoleSpies = (['log', 'warn', 'error'] as const).map(m =>
      jest.spyOn(console, m).mockImplementation(() => {})
    );
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const fetchMock = jest.fn(async () => ({ ok: false, status: 404, text: async () => '' }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const ai = await import('./aiService.js');
    await ai.refreshAllHistoryBuckets({ strict: true });

    const hash = fake.data.get('history-gz:v1');
    expect(hash && typeof hash === 'object').toBe(true);
    expect(Object.keys(hash).length).toBe(1296);
    expect(fetchMock).toHaveBeenCalledTimes(1296);
    const hashWrites = fake.hsetCalls.filter(call => call.key === 'history-gz:v1');
    expect(hashWrites.length).toBeGreaterThan(0);
    for (const call of hashWrites) {
      expect(call.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    expect(cache.setStrict).toHaveBeenCalledWith('history-buckets-primed-at', expect.any(Number));
    consoleSpies.forEach(spy => spy.mockRestore());

    jest.resetModules();
    const consoleSpies2 = (['log', 'warn', 'error'] as const).map(m =>
      jest.spyOn(console, m).mockImplementation(() => {})
    );
    const fakeFail = new FakeRedis();
    fakeFail.failHsetCallNumber = 1;
    const failCache = makeCacheDouble(new Map(), { targets: () => ({ client: fakeFail, prefix: '' }) });
    jest.doMock('./cache.js', () => failCache);
    global.fetch = jest.fn(async () => ({ ok: false, status: 404, text: async () => '' })) as unknown as typeof fetch;
    const aiFail = await import('./aiService.js');
    await expect(aiFail.refreshAllHistoryBuckets({ strict: true })).rejects.toThrow(/hset failed halfway/);
    expect(failCache.setStrict).not.toHaveBeenCalledWith('history-buckets-primed-at', expect.anything());
    consoleSpies2.forEach(spy => spy.mockRestore());
  });

  it('1 a second refresh with the same data writes no history field and an unreadable old value counts as changed', async () => {
    jest.resetModules();
    const consoleSpies = (['log', 'warn', 'error'] as const).map(m =>
      jest.spyOn(console, m).mockImplementation(() => {})
    );
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    global.fetch = jest.fn(async () => ({ ok: false, status: 404, text: async () => '' })) as unknown as typeof fetch;
    const ai = await import('./aiService.js');
    await ai.refreshAllHistoryBuckets({ strict: true });
    const hash = fake.data.get('history-gz:v1');
    expect(Object.keys(hash).length).toBe(1296);

    fake.resetCalls();
    await ai.refreshAllHistoryBuckets({ strict: true });
    expect(fake.hsetCalls.filter(call => call.key === 'history-gz:v1')).toEqual([]);

    hash.aa = 'not valid gzip';
    fake.resetCalls();
    await ai.refreshAllHistoryBuckets({ strict: true });
    const writes = fake.hsetCalls.filter(call => call.key === 'history-gz:v1');
    expect(writes.length).toBe(1);
    expect(Object.keys(writes[0].fields)).toEqual(['aa']);
    consoleSpies.forEach(spy => spy.mockRestore());
  });

  it('5 old history-bucket fallback reads in parallel groups of 50 when the hash is empty', async () => {
    jest.resetModules();
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    let inFlight = 0;
    let maxInFlight = 0;
    cache.get.mockImplementation(async (key: string) => {
      if (String(key).startsWith('history-bucket:')) {
        inFlight++;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        await new Promise(resolve => setTimeout(resolve, 1));
        inFlight--;
      }
      return undefined;
    });
    jest.doMock('./cache.js', () => cache);
    const ai = await import('./aiService.js');
    await ai.readAllHistoryEntriesWithPrefix();
    expect(maxInFlight).toBe(50);
  });
});

describe('history bucket reads with a hash client', () => {
  it('a failed first load does not block the next request', async () => {
    jest.resetModules();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, text: async () => '' }) as unknown as typeof fetch;
    const fake = new FakeRedis();
    const storeMap = new Map<string, any>();
    storeMap.set('history-buckets-primed-at', { data: Date.now(), savedAt: Date.now() });
    jest.doMock('./cache.js', () => makeCacheDouble(storeMap, { targets: () => ({ client: fake, prefix: '' }) }));
    const realHmget = fake.hmget.bind(fake);
    fake.hmget = async () => { throw new Error('redis down'); };
    try {
      const ai = await import('./aiService.js');
      await expect(ai.ensureSponsorDataLoaded()).rejects.toThrow('redis down');
      fake.hmget = realHmget;
      await expect(ai.ensureSponsorDataLoaded()).resolves.toBeUndefined();
    } finally {
      global.fetch = originalFetch;
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('throws when HMGET fails instead of falling back to old keys', async () => {
    jest.resetModules();
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const cache = makeCacheDouble(new Map(), { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    fake.hmget = async () => {
      throw new Error('hmget down');
    };
    const ai = await import('./aiService.js');
    await expect(ai.readAllHistoryEntriesWithPrefix()).rejects.toThrow('hmget down');
    const oldReads = cache.get.mock.calls.filter((call: any[]) =>
      String(call[0]).startsWith('history-bucket:')
    );
    expect(oldReads).toEqual([]);
    errorSpy.mockRestore();
  });

  it('uses old keys only for an absent field and never deletes them', async () => {
    jest.resetModules();
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fake = new FakeRedis();
    const target = { client: fake, prefix: '' };
    const storeMap = new Map<string, any>();
    const oldAlpha = JSON.stringify({
      date: '2026-12-22',
      type: 'added',
      data: { company: 'Old Alpha Ltd', city: 'Leeds' },
    });
    const oldBeta = JSON.stringify({
      date: '2026-12-22',
      type: 'added',
      data: { company: 'Old Beta Ltd', city: 'Leeds' },
    });
    const oldGamma = JSON.stringify({
      date: '2026-12-22',
      type: 'added',
      data: { company: 'Old Gamma Ltd', city: 'Leeds' },
    });
    storeMap.set('history-bucket:aa', { data: oldAlpha, savedAt: Date.now() });
    storeMap.set('history-bucket:ab', { data: oldBeta, savedAt: Date.now() });
    storeMap.set('history-bucket:ac', { data: oldGamma, savedAt: Date.now() });
    const cache = makeCacheDouble(storeMap, { targets: () => target });
    jest.doMock('./cache.js', () => cache);
    const store = await import('./sponsorStore.js');
    const hashAlpha = store.gzipTextToBase64(
      JSON.stringify({
        date: '2026-12-22',
        type: 'added',
        data: { company: 'Hash Alpha Ltd', city: 'Bristol' },
      })
    );
    let unreadable = true;
    fake.hmget = async (_key: string, ...fields: string[]) =>
      fields.map(field => {
        if (field === 'aa') return hashAlpha;
        if (field === 'ac') return unreadable ? 'not valid gzip' : hashAlpha;
        return null;
      });
    const ai = await import('./aiService.js');
    // An unreadable bucket is an error, never an empty history.
    await expect(ai.readAllHistoryEntriesWithPrefix()).rejects.toThrow();
    unreadable = false;
    const entries = await ai.readAllHistoryEntriesWithPrefix();
    expect(entries.some(entry => entry.record.data.company === 'Hash Alpha Ltd')).toBe(true);
    expect(entries.some(entry => entry.record.data.company === 'Old Alpha Ltd')).toBe(false);
    expect(entries.some(entry => entry.record.data.company === 'Old Beta Ltd')).toBe(true);
    const oldReadKeys = cache.get.mock.calls
      .map((call: any[]) => String(call[0]))
      .filter((key: string) => key.startsWith('history-bucket:'));
    expect(oldReadKeys).not.toContain('history-bucket:aa');
    expect(oldReadKeys).not.toContain('history-bucket:ac');
    expect(oldReadKeys).toContain('history-bucket:ab');
    expect(storeMap.has('history-bucket:aa')).toBe(true);
    expect(storeMap.has('history-bucket:ab')).toBe(true);
    expect(storeMap.has('history-bucket:ac')).toBe(true);
    consoleSpy.mockRestore();
  });
});

describe('edge cache header', () => {
  it('11 cache header values stay inside today and drop to 300 otherwise', async () => {
    const { sponsorCacheControl } = await import('./edgeCache.js');
    const builtToday = '2026-12-24T00:05:00.000Z';
    expect(sponsorCacheControl(builtToday, new Date('2026-12-24T01:00:00.000Z')))
      .toBe('public, max-age=0, must-revalidate, s-maxage=3600');
    expect(sponsorCacheControl(builtToday, new Date('2026-12-24T23:30:00.000Z')))
      .toBe('public, max-age=0, must-revalidate, s-maxage=1800');
    expect(sponsorCacheControl(builtToday, new Date('2026-12-24T23:59:59.500Z')))
      .toBe('public, max-age=0, must-revalidate, s-maxage=1');
    expect(sponsorCacheControl('2026-12-23T23:59:59.000Z', new Date('2026-12-24T00:00:00.000Z')))
      .toBe('public, max-age=0, must-revalidate, s-maxage=300');
    expect(sponsorCacheControl(null, new Date('2026-12-24T12:00:00.000Z')))
      .toBe('public, max-age=0, must-revalidate, s-maxage=300');
    expect(sponsorCacheControl(builtToday, new Date('2026-12-24T01:00:00.000Z')))
      .not.toMatch(/stale-while-revalidate/);
  });
});

describe('warmSite', () => {
  it('14 warmSite runs only in production and never throws', async () => {
    jest.resetModules();
    const fetchSpy = jest.fn(async () => ({ ok: true, text: async () => '' }));
    global.fetch = fetchSpy as unknown as typeof fetch;
    const { warmSite } = await import('./publishSponsors.js');

    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    await warmSite();
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'compass.example';
    await warmSite();
    expect(fetchSpy).toHaveBeenCalledTimes(12);
    const urls = fetchSpy.mock.calls.map(call => String((call as any[])[0]));
    expect(urls).toContain('https://compass.example/');
    expect(urls).toContain('https://compass.example/updates/archive');
    expect(urls).toContain('https://compass.example/api/updates');
    expect(urls).toContain('https://compass.example/api/updates-archive');
    expect(urls).toContain('https://compass.example/api/petitions');
    expect(urls).toContain('https://compass.example/api/sponsor-changes');
    expect(urls).toContain('https://compass.example/api/sponsor-directory?industry=all&page=1&pageSize=24&route=all');
    expect(urls).toContain('https://compass.example/api/sponsor-status?companyName=Tesco%20Stores%20Limited');
    expect(urls).toContain('https://compass.example/api/sponsor-status?companyName=NHS');

    fetchSpy.mockRejectedValue(new Error('down'));
    await expect(warmSite()).resolves.toBeUndefined();
  });
});
