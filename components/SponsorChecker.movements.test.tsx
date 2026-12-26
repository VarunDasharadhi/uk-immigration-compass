import { act, render, screen, waitFor } from '@testing-library/react';
import { SponsorChecker } from './SponsorChecker';
import { apiClient } from '../services/apiClient';
import { cacheDelete, cacheSet } from '../utils/cache';

jest.mock('@vercel/analytics', () => ({
  pageview: jest.fn(),
  track: jest.fn(),
}));

jest.mock('../services/apiClient', () => ({
  apiClient: {
    checkSponsor: jest.fn(),
    fetchSponsorNews: jest.fn().mockResolvedValue([]),
    fetchSponsorDirectory: jest.fn().mockResolvedValue({
      total: 0,
      page: 1,
      pageSize: 24,
      items: [],
      industries: [],
      routes: [],
      mapGeneratedAt: null,
    }),
    fetchSponsorChanges: jest.fn(),
    lookupCompany: jest.fn(),
  },
}));

const MOVEMENTS = {
  date: '2026-12-22',
  addedTotal: 147,
  removedTotal: 206,
  items: [
    { company: 'Alpha Adds Ltd', town: 'Leeds', type: 'added' as const, date: '2026-12-22' },
    { company: 'Beta Removed Ltd', town: 'Hull', type: 'removed' as const, date: '2026-12-22' },
  ],
};

describe('SponsorChecker sidebar movements summary', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    jest.clearAllMocks();
    cacheDelete('sponsors:changes');
  });

  it('test_9_shows_the_date_without_totals_and_lists_the_movement_items', async () => {
    (apiClient.fetchSponsorChanges as jest.Mock).mockResolvedValue(MOVEMENTS);

    render(<SponsorChecker />);

    const summary = await screen.findByText(
      'Recent changes to the sponsor register, up to 22 December 2026. A selection is shown.'
    );
    expect(summary).toBeInTheDocument();
    expect(summary.textContent).not.toMatch(/147|206/);
    expect(screen.queryByText(/147/)).not.toBeInTheDocument();
    expect(screen.queryByText(/206/)).not.toBeInTheDocument();
    expect(screen.getByText('Alpha Adds Ltd')).toBeInTheDocument();
    expect(screen.getByText('Beta Removed Ltd')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Sponsor Checker & Updates' })).toBeInTheDocument();
    expect(
      screen.getByText('Check whether an employer holds a valid UK sponsor licence, and keep up with the latest register changes.')
    ).toBeInTheDocument();
  });

  it('checks a sidebar company in its own town', async () => {
    (apiClient.fetchSponsorChanges as jest.Mock).mockResolvedValue(MOVEMENTS);
    (apiClient.checkSponsor as jest.Mock).mockRejectedValue(new Error('not needed here'));
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    window.scrollTo = jest.fn() as unknown as typeof window.scrollTo;
    render(<SponsorChecker />);
    const item = await screen.findByRole('button', { name: 'Check Beta Removed Ltd' });
    await act(async () => item.click());
    expect(apiClient.checkSponsor).toHaveBeenLastCalledWith('Beta Removed Ltd', 'Hull');
    quiet.mockRestore();
  });

  it('shows the fallback sentence when there is no summary data', async () => {
    (apiClient.fetchSponsorChanges as jest.Mock).mockResolvedValue({
      date: '',
      addedTotal: 0,
      removedTotal: 0,
      items: [],
    });

    render(<SponsorChecker />);

    expect(
      await screen.findByText('The latest companies added to and removed from the official sponsor register.')
    ).toBeInTheDocument();
  });
});


describe('SponsorChecker recently added panel', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    jest.clearAllMocks();
    cacheDelete('sponsors:changes');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('15 ends right after its list with no h-full and keeps items-start on the grid', async () => {
    (apiClient.fetchSponsorChanges as jest.Mock).mockResolvedValue(MOVEMENTS);
    render(<SponsorChecker />);
    const heading = await screen.findByRole('heading', { name: /Recently Added/i });
    let node: HTMLElement | null = heading as HTMLElement;
    let outer: HTMLElement | null = null;
    while (node) {
      if (node.classList.contains('bg-slate-900')) { outer = node; break; }
      node = node.parentElement;
    }
    expect(outer).not.toBeNull();
    expect(outer!.classList.contains('h-full')).toBe(false);
    const grid = outer!.closest('.grid');
    expect(grid?.classList.contains('items-start')).toBe(true);
  });

  it('15 shows cached movements at once but always refetches in the background on mount', async () => {
    const OLD = {
      date: '2026-12-20',
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Cached Old Ltd', town: 'Leeds', type: 'added' as const, date: '2026-12-20' }],
    };
    const NEW = {
      date: '2026-12-22',
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Fresh New Ltd', town: 'Hull', type: 'added' as const, date: '2026-12-22' }],
    };
    cacheSet('sponsors:changes', OLD);
    let resolveFetch: (value: any) => void = () => {};
    (apiClient.fetchSponsorChanges as jest.Mock).mockImplementation(
      () => new Promise(resolve => { resolveFetch = resolve; })
    );
    render(<SponsorChecker />);
    expect(screen.getByText('Cached Old Ltd')).toBeInTheDocument();
    expect(apiClient.fetchSponsorChanges).toHaveBeenCalledTimes(1);
    await act(async () => { resolveFetch(NEW); });
    expect(await screen.findByText('Fresh New Ltd')).toBeInTheDocument();
  });

  it('15 keeps the shown items when a background refetch fails', async () => {
    const OLD = {
      date: '2026-12-20',
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Cached Old Ltd', town: 'Leeds', type: 'added' as const, date: '2026-12-20' }],
    };
    cacheSet('sponsors:changes', OLD);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (apiClient.fetchSponsorChanges as jest.Mock).mockRejectedValue(new Error('network down'));
    render(<SponsorChecker />);
    await waitFor(() => expect(apiClient.fetchSponsorChanges).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Cached Old Ltd')).toBeInTheDocument();
    errorSpy.mockRestore();
  });

  it('15 refetches when visible again only after the cached copy is older than 5 minutes', async () => {
    const OLD = {
      date: '2026-12-20',
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Cached Old Ltd', town: 'Leeds', type: 'added' as const, date: '2026-12-20' }],
    };
    const NEW = {
      date: '2026-12-22',
      addedTotal: 1,
      removedTotal: 0,
      items: [{ company: 'Fresh New Ltd', town: 'Hull', type: 'added' as const, date: '2026-12-22' }],
    };
    let now = 1_800_000_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    cacheSet('sponsors:changes', OLD);
    (apiClient.fetchSponsorChanges as jest.Mock)
      .mockResolvedValueOnce(OLD)
      .mockResolvedValueOnce(NEW);
    render(<SponsorChecker />);
    await waitFor(() => expect(apiClient.fetchSponsorChanges).toHaveBeenCalledTimes(1));

    now += 4 * 60 * 1000;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(apiClient.fetchSponsorChanges).toHaveBeenCalledTimes(1);

    now += 2 * 60 * 1000;
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(apiClient.fetchSponsorChanges).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Fresh New Ltd')).toBeInTheDocument();
    nowSpy.mockRestore();
  });
});
