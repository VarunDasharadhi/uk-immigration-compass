const originalFetch = global.fetch;

interface LedgerRecord {
  date: string;
  type: 'added' | 'removed' | 'updated' | 'none';
  data: { company?: string; city?: string; county?: string; tiers?: string[] };
}

interface RegisterRow {
  name: string;
  town?: string;
  route?: string;
}

let consoleSpies: jest.SpyInstance[] = [];

beforeEach(() => {
  consoleSpies = (['log', 'warn', 'error'] as const).map(mode =>
    jest.spyOn(console, mode).mockImplementation(() => {})
  );
});

afterEach(() => {
  consoleSpies.forEach(spy => spy.mockRestore());
  consoleSpies = [];
  global.fetch = originalFetch;
  jest.resetModules();
});

function bucketKey(company: string): string {
  const chars = company.toLowerCase().replace(/[^a-z0-9]/g, '');
  return chars.length >= 2 ? chars.slice(0, 2) : 'zz';
}

function seedLedger(store: Map<string, any>, records: LedgerRecord[]): void {
  const buckets = new Map<string, string[]>();
  for (const record of records) {
    const company = record.data && typeof record.data.company === 'string' ? record.data.company : '';
    const key = `history-bucket:${company ? bucketKey(company) : 'zz'}`;
    const lines = buckets.get(key) || [];
    lines.push(JSON.stringify(record));
    buckets.set(key, lines);
  }
  for (const [key, lines] of buckets) {
    store.set(key, { data: lines.join('\n'), savedAt: Date.now() });
  }
}

function makeCache(store: Map<string, any>, redis: any = null) {
  return {
    get: jest.fn(async (key: string) => store.get(key)?.data),
    set: jest.fn(async (key: string, data: any) => { store.set(key, { data, savedAt: Date.now() }); }),
    setMany: jest.fn(async (entries: Record<string, any>) => {
      const now = Date.now();
      for (const [key, data] of Object.entries(entries)) store.set(key, { data, savedAt: now });
    }),
    has: jest.fn((key: string) => store.has(key)),
    load: jest.fn(),
    ageMs: jest.fn((key: string) => {
      const entry = store.get(key);
      return entry ? Date.now() - entry.savedAt : Infinity;
    }),
    getRedisClient: jest.fn(() => redis),
  };
}

async function setup(options: {
  register?: RegisterRow[];
  ledger?: LedgerRecord[];
  loadRegister?: boolean;
  marker?: boolean;
  redis?: any;
  historyFetch?: (prefix: string) => any;
} = {}) {
  jest.resetModules();
  const store = new Map<string, any>();
  if (options.marker !== false) store.set('history-buckets-primed-at', { data: Date.now(), savedAt: Date.now() });
  if (options.ledger) seedLedger(store, options.ledger);
  const cache = makeCache(store, options.redis ?? null);
  jest.doMock('./cache.js', () => cache);

  const register = options.register ?? [];
  const csv = [
    'Organisation Name,Town/City,Type & Rating,Route',
    ...register.map(row => `${row.name},${row.town ?? 'London'},Worker (A rating),${row.route ?? 'Skilled Worker'}`),
  ].join('\n');

  const fetchMock = jest.fn(async (url: any) => {
    const target = String(url);
    if (target.includes('register-of-licensed-sponsors-workers')) {
      return { ok: true, status: 200, text: async () => '<a href="https://assets.publishing.service.gov.uk/test.csv">CSV</a>' };
    }
    if (target.includes('assets.publishing.service.gov.uk/test.csv')) {
      return { ok: true, status: 200, text: async () => csv };
    }
    if (target.includes('res.licensed-sponsors-uk.com/history/')) {
      const prefix = target.split('/history/')[1].replace('.txt', '');
      if (options.historyFetch) return options.historyFetch(prefix);
      return { ok: false, status: 404, text: async () => '' };
    }
    return { ok: false, status: 404, text: async () => '' };
  });
  global.fetch = fetchMock as unknown as typeof fetch;

  const mod = await import('./aiService');
  if (options.loadRegister !== false) {
    await mod.refreshSponsorRegister();
  }
  return { mod, store, cache, fetchMock };
}

function addRecords(count: number, prefix: string, type: 'added' | 'removed', date: string): LedgerRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    date,
    type,
    data: { company: `${prefix} ${String(i).padStart(2, '0')} Ltd`, city: 'Leeds' },
  }));
}

describe('sponsor movements summary', () => {
  it('1 reports true totals for the latest day, not the number of items shown', async () => {
    const ledger = [
      ...addRecords(30, 'Added', 'added', '2026-12-22'),
      ...addRecords(40, 'Removed', 'removed', '2026-12-22'),
    ];
    const { mod } = await setup({ register: [{ name: 'Current Holder Ltd' }], ledger });

    const result = await mod.getRecentSponsorMovements();

    expect(result.date).toBe('2026-12-22');
    expect(result.addedTotal).toBe(30);
    expect(result.removedTotal).toBe(40);
    expect(result.items).toHaveLength(12);
    expect(result.items.filter(i => i.type === 'added')).toHaveLength(6);
    expect(result.items.filter(i => i.type === 'removed')).toHaveLength(6);
  });

  it('2 selects 6+6 by deterministic hash, not the alphabetical first six', async () => {
    const ledger = [
      ...addRecords(30, 'Added', 'added', '2026-12-22'),
      ...addRecords(30, 'Removed', 'removed', '2026-12-22'),
    ];
    const { mod } = await setup({ register: [{ name: 'Current Holder Ltd' }], ledger });

    const result = await mod.getRecentSponsorMovements();
    const addedItems = result.items.filter(i => i.type === 'added');
    const removedItems = result.items.filter(i => i.type === 'removed');
    const alphabeticalFirstSix = Array.from({ length: 6 }, (_, i) => `Added ${String(i).padStart(2, '0')} Ltd`);

    expect(addedItems).toHaveLength(6);
    expect(removedItems).toHaveLength(6);
    expect(result.items.slice(0, 6).every(i => i.type === 'added')).toBe(true);
    expect(addedItems.map(i => i.company)).not.toEqual(alphabeticalFirstSix);
    expect(result.addedTotal).toBe(30);
    expect(result.removedTotal).toBe(30);
  });

  it('3 does not count a removed twin still on the register, nor its added twin', async () => {
    const ledger: LedgerRecord[] = [
      { date: '2026-12-20', type: 'removed', data: { company: 'X Ltd', city: 'London' } },
      { date: '2026-12-22', type: 'added', data: { company: 'X LIMITED', city: 'London' } },
    ];
    const { mod } = await setup({ register: [{ name: 'X LIMITED', town: 'London' }], ledger });

    const result = await mod.getRecentSponsorMovements();

    expect(result.addedTotal).toBe(0);
    expect(result.removedTotal).toBe(0);
    expect(result.date).toBe('');
    expect(result.items).toEqual([]);
  });

  it('4 does not show town or trading-name changes as removed and added', async () => {
    const ledger: LedgerRecord[] = [
      { date: '2026-12-22', type: 'removed', data: { company: 'Town Co Ltd', city: 'Leeds' } },
      { date: '2026-12-22', type: 'added', data: { company: 'Town Co Ltd', city: 'Manchester' } },
      { date: '2026-12-22', type: 'removed', data: { company: 'Trade Co Ltd t/a Old Name', city: 'Leeds' } },
      { date: '2026-12-22', type: 'added', data: { company: 'Trade Co Ltd t/a New Name', city: 'Leeds' } },
    ];
    const { mod } = await setup({ register: [{ name: 'Current Holder Ltd' }], ledger });

    const result = await mod.getRecentSponsorMovements();

    expect(result.addedTotal).toBe(0);
    expect(result.removedTotal).toBe(0);
    expect(result.date).toBe('');
    expect(result.items).toEqual([]);
  });

  it('5 includes a company starting with a digit in movements and history lookup', async () => {
    const ledger: LedgerRecord[] = [
      { date: '2026-12-22', type: 'added', data: { company: '3M UK PLC', city: 'Bracknell' } },
    ];
    const { mod } = await setup({ register: [{ name: '3M UK PLC', town: 'Bracknell' }], ledger });

    const movements = await mod.getRecentSponsorMovements();
    expect(movements.date).toBe('2026-12-22');
    expect(movements.addedTotal).toBe(1);
    expect(movements.items.some(i => i.company === '3M UK PLC' && i.type === 'added')).toBe(true);

    const lookup = await mod.checkSponsor('3M UK PLC');
    expect(lookup.status).toBe('Licensed');
    expect(lookup.history.some(h => h.status === 'Granted' && h.date === '2026-12-22')).toBe(true);
  });

  it('6 treats 404 buckets as empty and not missing in a strict refresh', async () => {
    const { mod, store } = await setup({ loadRegister: false, marker: false });

    await expect(mod.refreshAllHistoryBuckets({ strict: true })).resolves.toBeUndefined();

    expect(store.get('history-bucket:aa')?.data).toBe('');
    expect(store.get('history-bucket:00')?.data).toBe('');
  });

  it('14 returns no movements at all when the current register is empty', async () => {
    const ledger: LedgerRecord[] = [
      { date: '2026-12-22', type: 'removed', data: { company: 'Gone Ltd', city: 'Leeds' } },
    ];
    const { mod } = await setup({ register: [], ledger });

    const result = await mod.getRecentSponsorMovements();

    expect(result.date).toBe('');
    expect(result.removedTotal).toBe(0);
    expect(result.addedTotal).toBe(0);
    expect(result.items).toEqual([]);
  });

  it('skips a bad ledger record missing data.company', async () => {
    const ledger: LedgerRecord[] = [
      { date: '2026-12-22', type: 'added', data: { company: 'Good Ltd', city: 'Leeds' } },
      { date: '2026-12-22', type: 'added', data: {} },
    ];
    const { mod } = await setup({ register: [{ name: 'Good Ltd', town: 'Leeds' }], ledger });

    const result = await mod.getRecentSponsorMovements();

    expect(result.date).toBe('2026-12-22');
    expect(result.addedTotal).toBe(1);
    expect(result.items.map(i => i.company)).toEqual(['Good Ltd']);
  });
});

describe('sponsor identity matching and history', () => {
  it('7 does not treat Amazon as Licensed when only Amazon UK Services Ltd is listed', async () => {
    const { mod } = await setup({ register: [{ name: 'Amazon UK Services Ltd', town: 'London' }] });

    const result = await mod.checkSponsor('Amazon');

    expect(result.status).toBe('Not Found');
    expect(result.candidates?.some(c => c.name === 'Amazon UK Services Ltd')).toBe(true);
  });

  it('8 finds names with a leading The and Limited/Ltd variants', async () => {
    const { mod } = await setup({
      register: [
        { name: 'The University of Manchester', town: 'Manchester' },
        { name: 'Tesco Stores Limited', town: 'Welwyn Garden City' },
      ],
    });

    const university = await mod.checkSponsor('University of Manchester');
    expect(university.status).toBe('Licensed');
    expect(university.companyName).toBe('The University of Manchester');

    const tesco = await mod.checkSponsor('Tesco Stores Ltd');
    expect(tesco.status).toBe('Licensed');
    expect(tesco.companyName).toBe('Tesco Stores Limited');
  });

  it('9 finds Deloitte LLP for Deloitte but not for Deloitte Consulting Ltd', async () => {
    const { mod } = await setup({ register: [{ name: 'Deloitte LLP', town: 'London' }] });

    const deloitte = await mod.checkSponsor('Deloitte');
    expect(deloitte.status).toBe('Licensed');
    expect(deloitte.companyName).toBe('Deloitte LLP');

    const consulting = await mod.checkSponsor('Deloitte Consulting Ltd');
    expect(consulting.status).toBe('Not Found');
  });

  it('10 never reports Licensed for a query that only matches a trading name', async () => {
    const { mod } = await setup({ register: [{ name: 'Acme Ltd t/a Smith Solutions', town: 'Leeds' }] });

    const result = await mod.checkSponsor('Smith Solutions');

    expect(result.status).toBe('Not Found');
    expect(result.candidates?.[0].name).toBe('Acme Ltd t/a Smith Solutions');
  });

  it('11 says it is not sure and lists both when two distinct register entities match', async () => {
    const { mod } = await setup({
      register: [
        { name: 'Beta Ltd', town: 'Leeds' },
        { name: 'Beta Limited', town: 'London' },
      ],
    });

    const result = await mod.checkSponsor('Beta');

    expect(result.status).toBe('Not Found');
    expect(result.notes).toMatch(/not sure/i);
    const names = (result.candidates ?? []).map(c => c.name).sort();
    expect(names).toEqual(['Beta Limited', 'Beta Ltd']);
  });

  it('12 reports a removed company as Revoked for a format variant, but not across different base names', async () => {
    const { mod } = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [
        {
          date: '2026-12-22',
          type: 'removed',
          data: { company: 'Acme Services Limited', city: 'Bristol', tiers: ['Skilled Worker - Skilled Worker'] },
        },
      ],
    });

    const revoked = await mod.checkSponsor('Acme Services Ltd');
    expect(revoked.status).toBe('Revoked');
    expect(revoked.companyName).toBe('Acme Services Limited');

    const second = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [
        {
          date: '2026-12-22',
          type: 'removed',
          data: { company: 'X Services Ltd', city: 'London', tiers: ['Skilled Worker - Skilled Worker'] },
        },
      ],
    });

    const notRevoked = await second.mod.checkSponsor('X Ltd');
    expect(notRevoked.status).not.toBe('Revoked');
  });
});

describe('review fixes', () => {
  it('picking either name from that list opens its own answer', async () => {
    const { mod } = await setup({
      register: [
        { name: 'Acme', town: 'Leeds', route: 'Student' },
        { name: 'Acme Ltd', town: 'Leeds', route: 'Skilled Worker' },
      ],
    });
    const bare = await mod.checkSponsor('Acme', 'Leeds');
    expect(bare).toMatchObject({ status: 'Licensed', companyName: 'Acme', town: 'Leeds', routes: ['Student'] });
    const limited = await mod.checkSponsor('Acme Ltd', 'Leeds');
    expect(limited).toMatchObject({ status: 'Licensed', companyName: 'Acme Ltd', routes: ['Skilled Worker'] });
    // A town the name is not registered in decides nothing.
    expect((await mod.checkSponsor('Acme', 'York')).status).toBe('Not Found');
  });

  it('shows each namesake its own date and events, never the other one', async () => {
    const ledger = [
      { date: '2022-02-08', type: 'none' as const, data: { company: 'Riverside Surgery', city: 'Inverness' } },
      { date: '2023-05-01', type: 'added' as const, data: { company: 'Riverside Surgery', city: 'Hull' } },
      { date: '2025-11-05', type: 'added' as const, data: { company: 'Riverside Surgery', city: 'Blackwood' } },
      { date: '2026-01-10', type: 'removed' as const, data: { company: 'Riverside Surgery', city: 'Hull' } },
    ];
    const { mod } = await setup({
      register: [
        { name: 'Riverside Surgery', town: 'Inverness' },
        { name: 'Riverside Surgery', town: 'Blackwood' },
        { name: 'Riverside Surgery', town: 'Horsham' },
      ],
      ledger,
    });
    const inverness = await mod.checkSponsor('Riverside Surgery', 'Inverness');
    expect(inverness.dateGranted).toBe('2022-02-08');
    expect(inverness.history).toHaveLength(1);
    expect(inverness.history[0].details).toMatch(/^First observed/);
    const blackwood = await mod.checkSponsor('Riverside Surgery', 'Blackwood');
    expect(blackwood.history.map(h => `${h.date} ${h.status}`)).toEqual(['2025-11-05 Granted']);
    const horsham = await mod.checkSponsor('Riverside Surgery', 'Horsham');
    expect(horsham).toMatchObject({ status: 'Licensed', dateGranted: 'Unknown', history: [] });
  });

  it('finds the removed namesake, and never answers for a town it has no record of', async () => {
    const { mod } = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Riverside Surgery', city: 'Leeds' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Riverside Surgery', city: 'Leeds' } },
        { date: '2025-01-01', type: 'updated', data: { company: 'Riverside Surgery', city: 'York' } },
      ],
    });
    const found = await mod.checkSponsor('Riverside Surgery');
    expect(found).toMatchObject({ status: 'Revoked', town: 'Leeds', dateGranted: '2022-02-08' });
    expect(found.history.map(h => h.date)).toEqual(['2022-02-08', '2024-06-01']);
    expect((await mod.checkSponsor('Riverside Surgery', 'Hull')).status).toBe('Not Found');
  });

  it('a removed sponsor never opens as the licensed namesake in another town', async () => {
    const { mod } = await setup({
      register: [{ name: 'Riverside Practice', town: 'Leeds' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Riverside Practice', city: 'York' } },
        { date: '2023-01-01', type: 'added', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Riverside Practice', city: 'York' } },
      ],
    });
    expect(await mod.checkSponsor('Riverside Practice', 'York')).toMatchObject({
      status: 'Revoked', town: 'York', dateGranted: '2022-02-08',
    });
    expect((await mod.checkSponsor('Riverside Practice', 'Hull')).status).toBe('Not Found');
    const leeds = await mod.checkSponsor('Riverside Practice', 'Leeds');
    expect(leeds).toMatchObject({ status: 'Licensed', dateGranted: '2023-01-01' });
    expect(leeds.history).toHaveLength(1);
  });

  it('does not report the old town of a sponsor that moved as a removal', async () => {
    const { mod } = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2024-06-01', type: 'added', data: { company: 'Riverside Practice', city: 'York' } },
      ],
    });
    expect((await mod.checkSponsor('Riverside Practice')).status).toBe('Not Found');
    expect((await mod.checkSponsor('Riverside Practice', 'Leeds')).status).toBe('Not Found');
  });

  it('does not report the old town either when the ledger lists the arrival first', async () => {
    const { mod } = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2024-06-01', type: 'added', data: { company: 'Riverside Practice', city: 'York' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Riverside Practice', city: 'Leeds' } },
      ],
    });
    expect((await mod.checkSponsor('Riverside Practice')).status).toBe('Not Found');
  });

  it('a town pick opens only entries in that town, however the name is written', async () => {
    const { mod } = await setup({
      register: [
        { name: 'Riverside Surgery', town: 'Leeds' },
        { name: 'The Riverside Surgery', town: 'York' },
        { name: 'Acme Company', town: 'Leeds' },
        { name: 'Acme Company', town: 'Hull' },
        { name: 'Acme', town: 'York' },
        { name: 'A Person T/A Cheeky Chicken', town: 'Portsmouth' },
      ],
      ledger: [
        { date: '2023-01-01', type: 'added', data: { company: 'A Person T/A Premier Store', city: 'Portsmouth' } },
        { date: '2024-01-01', type: 'removed', data: { company: 'A Person T/A Premier Store', city: 'Portsmouth' } },
      ],
    });
    expect((await mod.checkSponsor('Riverside Surgery', 'York')).town).toBe('York');
    // Not turned into "Acme" in York, and the towns that do exist are offered.
    const company = await mod.checkSponsor('Acme Company', 'York');
    expect(company.status).toBe('Not Found');
    expect((company.candidates ?? []).map(c => c.town).sort()).toEqual(['Hull', 'Leeds']);
    expect(await mod.checkSponsor('A Person T/A Premier Store', 'Portsmouth')).toMatchObject({
      status: 'Revoked', companyName: 'A Person T/A Premier Store',
    });
  });

  it('a town of "-" or a name without its trading name does not open a namesake', async () => {
    const { mod } = await setup({
      register: [
        { name: 'Riverside Practice', town: 'Leeds' },
        { name: 'A Person T/A Cheeky Chicken', town: 'Portsmouth' },
      ],
      ledger: [
        { date: '2023-01-01', type: 'added', data: { company: 'A Person', city: 'Portsmouth' } },
        { date: '2024-01-01', type: 'removed', data: { company: 'A Person', city: 'Portsmouth' } },
      ],
    });
    expect((await mod.checkSponsor('Riverside Practice', '-')).status).toBe('Not Found');
    expect(await mod.checkSponsor('A Person', 'Portsmouth')).toMatchObject({ status: 'Revoked', companyName: 'A Person' });
  });

  it('gives no start date to a sponsor we only ever saw being removed', async () => {
    const { mod } = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [{ date: '2024-06-01', type: 'removed', data: { company: 'Gone Ltd', city: 'Leeds' } }],
    });
    const gone = await mod.checkSponsor('Gone Ltd');
    expect(gone).toMatchObject({ status: 'Revoked', dateGranted: 'Unknown' });
    expect(gone.history.map(h => `${h.date} ${h.status}`)).toEqual(['2024-06-01 Revoked']);
  });

  it('shows its own first date for a sponsor that arrived as a namesake left', async () => {
    const { mod } = await setup({
      register: [{ name: 'Riverside Practice', town: 'London' }],
      ledger: [
        { date: '2022-02-08', type: 'added', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2024-03-01', type: 'removed', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2024-03-01', type: 'added', data: { company: 'Riverside Practice', city: 'London' } },
      ],
    });
    const london = await mod.checkSponsor('Riverside Practice');
    expect(london).toMatchObject({ status: 'Licensed', dateGranted: '2024-03-01' });
    expect(london.history).toHaveLength(1);
    expect(london.history[0].details).toMatch(/^First observed/);
  });

  it('opens a Ltd company even when our list spells its town differently from the register', async () => {
    // A Ltd name is unique, and history and register disagree on the town for some.
    // Answering "Not Found" here would hide a real licence; the card names the real town.
    const { mod } = await setup({ register: [{ name: 'Example Brewery Ltd', town: 'Enfield' }] });
    expect(await mod.checkSponsor('Example Brewery Ltd', 'London')).toMatchObject({
      status: 'Licensed', town: 'Enfield',
    });
  });

  it('keeps the grant date of a removed sponsor when its namesake is licensed', async () => {
    const { mod } = await setup({
      register: [{ name: 'Riverside Practice', town: 'Leeds' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Riverside Practice', city: 'Leeds' } },
        { date: '2023-05-01', type: 'added', data: { company: 'Riverside Practice', city: 'York' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Riverside Practice', city: 'York' } },
      ],
    });
    const york = await mod.checkSponsor('Riverside Practice', 'York');
    expect(york).toMatchObject({ status: 'Revoked', dateGranted: '2023-05-01' });
    expect(york.history[0].details).toMatch(/^Added to/);
  });

  it('opens a removed sponsor with no town, or a town spelled with other marks', async () => {
    const { mod } = await setup({
      register: [{ name: 'Someone Else Ltd', town: 'Leeds' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Northgate Clinic', city: '' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Northgate Clinic', city: '' } },
        { date: '2022-02-08', type: 'none', data: { company: 'Southgate Clinic', city: 'St. Albans' } },
        { date: '2024-06-01', type: 'removed', data: { company: 'Southgate Clinic', city: 'St Albans' } },
      ],
    });
    expect((await mod.checkSponsor('Northgate Clinic', 'Unknown')).status).toBe('Revoked');
    expect((await mod.checkSponsor('Southgate Clinic', 'St. Albans')).status).toBe('Revoked');
  });

  it('dates the licence held now, and says since at least when an older one may be its own', async () => {
    const { mod } = await setup({
      register: [{ name: 'Back Again Ltd', town: 'Leeds' }, { name: 'Moved Surgery', town: 'York' }],
      ledger: [
        { date: '2022-02-08', type: 'none', data: { company: 'Back Again Ltd', city: 'Leeds' } },
        { date: '2023-01-01', type: 'removed', data: { company: 'Back Again Ltd', city: 'Leeds' } },
        { date: '2025-03-01', type: 'added', data: { company: 'Back Again Ltd', city: 'Leeds' } },
        { date: '2022-02-08', type: 'none', data: { company: 'Moved Surgery', city: 'Leeds' } },
        { date: '2023-05-01', type: 'removed', data: { company: 'Moved Surgery', city: 'Leeds' } },
        { date: '2023-05-02', type: 'added', data: { company: 'Moved Surgery', city: 'York' } },
      ],
    });
    const back = await mod.checkSponsor('Back Again Ltd');
    expect(back.dateGranted).toBe('2025-03-01');
    expect(back.history.map(h => h.date)).toEqual(['2023-01-01', '2025-03-01']);
    const moved = await mod.checkSponsor('Moved Surgery');
    expect(moved.dateGranted).toBe('2023-05-02');
    expect(moved.history[0].details).toMatch(/^First observed/);
  });

  it('gives no date when the last event known is a removal but the licence is back', async () => {
    const { mod } = await setup({
      register: [{ name: 'Back Ltd', town: 'Leeds' }],
      ledger: [
        { date: '2023-01-01', type: 'added', data: { company: 'Back Ltd', city: 'Leeds' } },
        { date: '2025-06-01', type: 'removed', data: { company: 'Back Ltd', city: 'Leeds' } },
      ],
    });
    const back = await mod.checkSponsor('Back Ltd');
    expect(back).toMatchObject({ status: 'Licensed', dateGranted: 'Unknown' });
    expect(back.history).toHaveLength(2);
  });

  it('opens a picked entry that has no town on the register', async () => {
    const { mod } = await setup({
      register: [{ name: 'Acme', town: '', route: 'Student' }, { name: 'Acme', town: 'Leeds' }],
    });
    const list = await mod.checkSponsor('Acme');
    const blank = (list.candidates ?? []).find(c => c.town !== 'Leeds')!;
    expect(await mod.checkSponsor(blank.name, blank.town)).toMatchObject({ status: 'Licensed', routes: ['Student'] });
  });

  it('is not sure when a bare name and a Ltd name share a town', async () => {
    const { mod } = await setup({ register: [{ name: 'Acme', town: 'Leeds' }, { name: 'Acme Ltd', town: 'Leeds' }] });
    expect((await mod.checkSponsor('The Acme')).status).toBe('Not Found');
  });

  it('does not confirm a Ltd query against a bare register name', async () => {
    const { mod } = await setup({ register: [{ name: 'London Clinic', town: 'London' }] });
    const result = await mod.checkSponsor('London Clinic Ltd');
    expect(result.status).toBe('Not Found');
    expect(result.candidates?.[0].name).toBe('London Clinic');
  });
});

describe('shared movements cache write', () => {
  it('writes a non-empty summary under the v2 key and memoises it', async () => {
    const redis = { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK'), del: jest.fn().mockResolvedValue(1) };
    const { mod } = await setup({
      register: [{ name: 'New Co Ltd' }],
      ledger: [{ date: '2026-12-22', type: 'added', data: { company: 'New Co Ltd', city: 'Leeds' } }],
      redis,
    });

    const first = await mod.getRecentSponsorMovements();
    await mod.getRecentSponsorMovements();

    expect(first.addedTotal).toBe(1);
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledWith('sponsor-recent-changes:v2', JSON.stringify(first), expect.anything());
    expect(redis.get).toHaveBeenCalledTimes(1);
  });
});


describe('empty register safety', () => {
  it('test_14_empty_register_throws_plain_error_and_caches_nothing', async () => {
    const { mod, cache } = await setup({ register: [], loadRegister: false });
    cache.set.mockClear();
    cache.setMany.mockClear();

    await expect(mod.checkSponsor('Acme Ltd')).rejects.toThrow(
      'We could not load the sponsor register just now. Please try again shortly.'
    );
    expect(cache.set).not.toHaveBeenCalled();
    expect(cache.setMany).not.toHaveBeenCalled();

    global.fetch = jest.fn(async (url: any) => {
      if (String(url).includes('register-of-licensed-sponsors-workers')) {
        return { ok: false, status: 503, text: async () => '' };
      }
      throw new Error('Unexpected fetch');
    }) as unknown as typeof fetch;
    await expect(mod.refreshSponsorRegister({ strict: true })).rejects.toThrow(/503/);
  });
});

describe('multi-town bare names', () => {
  it('test_f2_bare_name_in_six_towns_is_not_sure_with_one_choice_per_town', async () => {
    const towns = ['Bristol', 'Leeds', 'Manchester', 'Birmingham', 'Liverpool', 'Sheffield'];
    const register = [
      ...towns.flatMap(town => [
        { name: 'Riverside Medical Practice', town },
        { name: 'Riverside Medical Practice', town, route: 'Student' },
      ]),
    ];
    const { mod } = await setup({ register });
    const result = await mod.checkSponsor('Riverside Medical Practice');
    expect(result.status).toBe('Not Found');
    expect(result.notes).toMatch(/not sure/i);
    expect(result.candidates).toHaveLength(towns.length);
    expect([...new Set((result.candidates ?? []).map(candidate => candidate.town))].sort()).toEqual(
      [...towns].sort()
    );

    const withForm = await setup({
      register: [
        { name: 'Riverside Medical Practice Ltd', town: 'Bristol' },
        { name: 'Riverside Medical Practice Ltd', town: 'Leeds' },
      ],
    });
    expect((await withForm.mod.checkSponsor('Riverside Medical Practice Ltd')).status).toBe(
      'Licensed'
    );

    const oneTown = await setup({
      register: [
        { name: 'Riverside Medical Practice', town: 'Bristol' },
        { name: 'Riverside Medical Practice', town: 'Bristol', route: 'Student' },
      ],
    });
    expect((await oneTown.mod.checkSponsor('Riverside Medical Practice')).status).toBe(
      'Licensed'
    );
  });
});

describe('town choices and shared names', () => {
  it('test_g3_chosen_town_narrows_exact_matches_routes_and_cache_keys', async () => {
    const { mod, cache } = await setup({
      register: [
        { name: 'Riverside Practice', town: 'Bristol', route: 'Skilled Worker' },
        { name: 'Riverside Practice', town: 'Bristol', route: 'Graduate' },
        { name: 'Riverside Practice', town: 'Leeds', route: 'Student' },
      ],
    });

    const notSure = await mod.checkSponsor('Riverside Practice');
    expect(notSure.status).toBe('Not Found');
    expect((notSure.candidates ?? []).map(c => c.town).sort()).toEqual(['Bristol', 'Leeds']);

    const leeds = await mod.checkSponsor('Riverside Practice', '  LEEDS  ');
    expect(leeds.status).toBe('Licensed');
    expect(leeds.town).toBe('Leeds');
    expect(leeds.routes).toEqual(['Student']);

    const bristol = await mod.checkSponsor('Riverside Practice', 'Bristol');
    expect(bristol.status).toBe('Licensed');
    expect(bristol.town).toBe('Bristol');
    expect(bristol.routes.sort()).toEqual(['Graduate', 'Skilled Worker']);

    const ignoredTown = await mod.checkSponsor('Riverside Practice', 'Glasgow');
    expect(ignoredTown.status).toBe('Not Found');
    expect((ignoredTown.candidates ?? []).map(c => c.town).sort()).toEqual(['Bristol', 'Leeds']);

    const keys = cache.set.mock.calls
      .map(call => String(call[0]))
      .filter(key => key.startsWith('sponsor:'));
    expect(keys.some(key => key.endsWith(':leeds'))).toBe(true);
    expect(keys.some(key => key.endsWith(':bristol'))).toBe(true);
    expect(keys.some(key => key.endsWith(':glasgow'))).toBe(true);
  });

  it('test_g4_bare_exact_name_next_to_company_form_is_not_sure_one_per_name_and_town', async () => {
    const { mod } = await setup({
      register: [
        { name: 'Acme', town: 'Leeds', route: 'Skilled Worker' },
        { name: 'Acme', town: 'Leeds', route: 'Student' },
        { name: 'Acme Ltd', town: 'Leeds', route: 'Skilled Worker' },
        { name: 'Acme Limited', town: 'Bristol', route: 'Skilled Worker' },
        { name: 'Acme LLP', town: 'London', route: 'Skilled Worker' },
      ],
    });

    const bare = await mod.checkSponsor('Acme');
    expect(bare.status).toBe('Not Found');
    expect(bare.notes).toMatch(/not sure/i);
    const choices = (bare.candidates ?? []).map(c => `${c.name}|${c.town}`).sort();
    expect(choices).toEqual(['Acme Ltd|Leeds', 'Acme Limited|Bristol', 'Acme LLP|London', 'Acme|Leeds'].sort());

    const withForm = await mod.checkSponsor('Acme Ltd');
    expect(withForm.status).toBe('Licensed');
    expect(withForm.companyName).toBe('Acme Ltd');

    const inLeeds = await mod.checkSponsor('Acme', 'Leeds');
    // The town means this entry was picked from the list, so it opens.
    expect(inLeeds.status).toBe('Licensed');
    expect(inLeeds.companyName).toBe('Acme');

    const inBristol = await mod.checkSponsor('Acme', 'Bristol');
    expect(inBristol.status).toBe('Licensed');
    expect(inBristol.companyName).toBe('Acme Limited');
  });
});
