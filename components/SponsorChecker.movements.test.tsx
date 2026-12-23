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

  it('13 shows the date and totals sentence and lists the movement items', async () => {
    (apiClient.fetchSponsorChanges as jest.Mock).mockResolvedValue(MOVEMENTS);

    render(<SponsorChecker />);

    expect(
      await screen.findByText('On 22 December 2026: 147 added and 206 removed from the sponsor register. A selection is shown.')
    ).toBeInTheDocument();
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
