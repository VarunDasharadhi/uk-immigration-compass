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
  failGet = false;
  tamperHgetall: ((key: string, obj: Record<string, string>) => Record<string, string>) | null = null;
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
  async set(key: string, value: any, opts?: { ex?: number }) {
    this.record('set', key, value, opts);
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
    let obj: Record<string, string> = { ...hash };
    if (this.tamperHgetall) obj = this.tamperHgetall(key, obj);
    return Object.entries(obj).flat();
  }
  async hmget(key: string, ...fields: string[]) {
    this.record('hmget', key, ...fields);
    const hash = this.data.get(key);
    return fields.map(field =>
      hash && typeof hash === 'object' && Object.prototype.hasOwnProperty.call(hash, field)
        ? hash[field]
        : null
    );
  }
  multi() {
    const ops: (() => Promise<any>)[] = [];
    const tx: any = {
      persist: (key: string) => { ops.push(() => this.persist(key)); return tx; },
      set: (key: string, value: any) => { ops.push(() => this.set(key, value)); return tx; },
      expire: (key: string, seconds: number) => { ops.push(() => this.expire(key, seconds)); return tx; },
      exec: async () => {
        const results: any[] = [];
        for (const op of ops) results.push(await op());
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
      .filter(key => key.startsWith('sponsor:v5:') || key.startsWith('history-bucket:'));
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

    fake.tamperHgetall = (key, obj) => {
      if (key.includes(':shards')) {
        const firstField = Object.keys(obj)[0];
        return { ...obj, [firstField]: obj[firstField] + 'x' };
      }
      return obj;
    };
    await expect(
      store.publishStore(target, minimalPieces(2, '2026-12-23'), { minRegisterRows: 1 })
    ).rejects.toThrow(/Read-back sha256 differs/);

    const pointerAfter = await store.getSponsorStorePointer({ fresh: true });
    expect(pointerAfter?.version).toBe(oldPointer!.version);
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
