import { render, screen } from '@testing-library/react';
import { SponsorChecker } from './SponsorChecker';
import { apiClient } from '../services/apiClient';
import { cacheDelete } from '../utils/cache';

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
