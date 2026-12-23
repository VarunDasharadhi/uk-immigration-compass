import { getPetitions, refreshPetitions } from './aiService';

const mockCacheGet = jest.fn();
const mockCacheSet = jest.fn().mockResolvedValue(undefined);

jest.mock('./cache.js', () => ({
  get: (...args: any[]) => mockCacheGet(...args),
  set: (...args: any[]) => mockCacheSet(...args),
  setMany: jest.fn().mockResolvedValue(undefined),
  has: jest.fn().mockReturnValue(false),
  load: jest.fn(),
  ageMs: jest.fn().mockReturnValue(Infinity),
  getRedisClient: jest.fn().mockReturnValue(null),
}));

const TERMS = [
  'immigration', 'visa', 'asylum', 'ILR', 'deportation', 'migration', 'migrant',
  'refugee', 'settlement', 'citizenship', 'leave to remain', 'long residence',
  'small boats', 'youth mobility', 'foreign', 'skilled worker',
];

const originalFetch = global.fetch;
const hadFetch = Object.prototype.hasOwnProperty.call(global, 'fetch');

function termFromUrl(url: string): string | null {
  const match = /[?&]q=([^&]*)/.exec(url);
  return match ? decodeURIComponent(match[1]) : null;
}

function pageFromUrl(url: string): number {
  const match = /[?&]page=(\d+)/.exec(url);
  return match ? Number(match[1]) : 1;
}

function petition(
  id: number,
  sigs: number,
  action = `Visa reform petition ${id}`,
  overrides: Partial<{ background: string; state: string }> = {}
) {
  return {
    id,
    attributes: {
      action,
      signature_count: sigs,
      state: overrides.state ?? 'open',
      background: overrides.background ?? 'Background text',
      debate_outcome_at: null,
      debate_scheduled_on: null,
      government_response_at: null,
      response_threshold_reached_at: null,
    },
  };
}

const envelope = (items: ReturnType<typeof petition>[], next: string | null) => ({
  ok: true,
  json: async () => ({ data: items, links: { next } }),
});

function storedPetitions() {
  const call = mockCacheSet.mock.calls.find(c => c[0] === 'petitions:v4');
  expect(call).toBeTruthy();
  return call![1].petitions as any[];
}

function serveFirstPageOnly(items: ReturnType<typeof petition>[]) {
  global.fetch = jest.fn(async (url: any) => {
    if (pageFromUrl(String(url)) === 1) return envelope(items, null);
    return envelope([], null);
  }) as unknown as typeof fetch;
}

afterEach(() => {
  if (hadFetch) global.fetch = originalFetch;
  else delete (global as any).fetch;
});

beforeEach(() => {
  mockCacheGet.mockReset().mockResolvedValue([]);
  mockCacheSet.mockReset().mockResolvedValue(undefined);
});

describe('refreshPetitions summaries', () => {
  it('ends a long background at the last complete sentence between 80 and 240 characters', async () => {
    const first = 'The petition asks for a review of the immigration rules, including e.g. the treatment of families and a fee of 3.5 percent, before Parliament debates the changes and decides what happens next.';
    expect(first.length).toBeGreaterThanOrEqual(80);
    expect(first.length).toBeLessThanOrEqual(240);
    const background = `${first} This second sentence pushes the whole background well past the two hundred and forty character limit so the summary has to stop before the end of this text.`;
    expect(background.length).toBeGreaterThan(240);
    serveFirstPageOnly([petition(1, 100, 'Visa reform petition', { background })]);

    await refreshPetitions();

    expect(storedPetitions()[0].summary).toBe(first);
  });

  it('cuts a long background with no sentence end at a whole word with an ellipsis and never over 240 characters', async () => {
    const background = Array.from({ length: 80 }, (_, i) => `word${i + 1}`).join(' ');
    serveFirstPageOnly([petition(1, 100, 'Visa reform petition', { background })]);

    await refreshPetitions();

    const summary: string = storedPetitions()[0].summary;
    expect(summary.endsWith('…')).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(240);
    const body = summary.slice(0, -1);
    expect(background.startsWith(body)).toBe(true);
    expect(background[body.length]).toBe(' ');
  });

  it('leaves a short background unchanged and collapses its whitespace', async () => {
    const background = 'A short   background\nwith ordinary words.';
    serveFirstPageOnly([petition(1, 100, 'Visa reform petition', { background })]);

    await refreshPetitions();

    expect(storedPetitions()[0].summary).toBe('A short background with ordinary words.');
  });
});

describe('refreshPetitions title relevance', () => {
  it('keeps the immigration titles', async () => {
    serveFirstPageOnly([
      petition(1, 400, 'Launch a public inquiry into illegal migration in the UK'),
      petition(2, 300, 'Keep 10-year Long Residence Route for people already living in the UK'),
      petition(3, 200, 'End the ban of care workers bringing dependants to the UK'),
      petition(4, 100, 'Deploy the Royal Navy to turn illegal small boats back to France'),
    ]);

    await refreshPetitions();

    expect(storedPetitions().map(p => p.title)).toEqual([
      'Launch a public inquiry into illegal migration in the UK',
      'Keep 10-year Long Residence Route for people already living in the UK',
      'End the ban of care workers bringing dependants to the UK',
      'Deploy the Royal Navy to turn illegal small boats back to France',
    ]);
  });

  it('drops titles that only contain sponsorship or dependent inside other words', async () => {
    serveFirstPageOnly([
      petition(1, 500, 'Visa reform petition'),
      petition(2, 400, 'Seek a coordinated UK-wide independent inquiry into pet food safety regulation'),
      petition(3, 300, 'Appoint independent body to bar elected officials with discriminatory views'),
      petition(4, 200, 'Ban alcohol sponsorship in sport'),
    ]);

    await refreshPetitions();

    expect(storedPetitions().map(p => p.title)).toEqual(['Visa reform petition']);
  });

  it('drops items whose state is not open', async () => {
    serveFirstPageOnly([
      petition(1, 500, 'Visa reform petition', { state: 'open' }),
      petition(2, 400, 'Asylum reform petition', { state: 'closed' }),
    ]);

    await refreshPetitions();

    expect(storedPetitions().map(p => p.id)).toEqual(['pet-1']);
  });
});

describe('refreshPetitions breadth', () => {
  it('follows more than two pages, dedupes across terms, and stores sorted under petitions:v4', async () => {
    global.fetch = jest.fn(async (url: any) => {
      const u = String(url);
      const term = termFromUrl(u);
      const page = pageFromUrl(u);
      if (term === 'immigration') {
        if (page === 1) {
          return envelope([petition(1, 500), petition(2, 400)], 'https://petition.parliament.uk/petitions.json?page=2&q=immigration&state=open');
        }
        if (page === 2) {
          return envelope([petition(101, 10)], 'https://petition.parliament.uk/petitions.json?page=3&q=immigration&state=open');
        }
        if (page === 3) return envelope([petition(102, 5)], null);
      }
      if (term === 'visa') return envelope([petition(2, 400), petition(3, 300)], null);
      if (term === 'asylum') return envelope([petition(4, 200)], null);
      if (term === 'ILR') return envelope([petition(5, 100)], null);
      if (term === 'deportation') return envelope([petition(6, 50)], null);
      return envelope([], null);
    }) as unknown as typeof fetch;

    await refreshPetitions();

    const stored = storedPetitions();
    expect(stored.map((p: any) => p.signatures)).toEqual([500, 400, 300, 200, 100, 50, 10, 5]);
    expect(new Set(stored.map((p: any) => p.id)).size).toBe(stored.length);
  });

  it('caps the stored set at 100 petitions', async () => {
    global.fetch = jest.fn(async (url: any) => {
      const u = String(url);
      const term = termFromUrl(u) || '';
      const termIndex = TERMS.indexOf(term);
      const base = termIndex * 1000;
      const ids = Array.from({ length: 120 }, (_, i) => base + i + 1);
      const page = pageFromUrl(u);
      const slice = page === 1 ? ids.slice(0, 60) : ids.slice(60);
      return envelope(slice.map(id => petition(id, id)), page === 1 ? u + '&page=2' : null);
    }) as unknown as typeof fetch;

    await refreshPetitions();

    const stored = storedPetitions();
    expect(stored).toHaveLength(100);
    const sigs = stored.map((p: any) => p.signatures);
    expect([...sigs].sort((a: number, b: number) => b - a)).toEqual(sigs);
  });

  it('throws when a later page fails and stores nothing', async () => {
    global.fetch = jest.fn(async (url: any) => {
      const u = String(url);
      const term = termFromUrl(u);
      const page = pageFromUrl(u);
      if (term === 'immigration') {
        if (page === 1) {
          return envelope([petition(1, 500)], 'https://petition.parliament.uk/petitions.json?page=2&q=immigration&state=open');
        }
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return envelope([], null);
    }) as unknown as typeof fetch;

    await expect(refreshPetitions()).rejects.toThrow('Parliament petitions request failed');
    expect(mockCacheSet).not.toHaveBeenCalled();
  });
});

describe('getPetitions cache key', () => {
  it('reads the v4 key and serves it without a refresh', async () => {
    const stored = { petitions: [{ id: 'pet-1' }], sources: [], signatureHistory: [] };
    mockCacheGet.mockReset().mockImplementation(async (key: string) =>
      key === 'petitions:v4' ? stored : undefined
    );
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;

    const result = await getPetitions();
    expect(result).toBe(stored);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
