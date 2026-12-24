import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SponsorChecker } from './SponsorChecker';
import { apiClient } from '../services/apiClient';

jest.mock('@vercel/analytics', () => ({
  pageview: jest.fn(),
  track: jest.fn(),
}));

jest.mock('../services/apiClient', () => ({
  apiClient: {
    checkSponsor: jest.fn(),
    fetchSponsorNews: jest.fn(),
    fetchSponsorDirectory: jest.fn().mockResolvedValue({
      total: 0,
      page: 1,
      pageSize: 24,
      items: [],
      industries: [],
      routes: [],
      mapGeneratedAt: null,
    }),
    fetchSponsorChanges: jest.fn().mockResolvedValue({ date: '', addedTotal: 0, removedTotal: 0, items: [] }),
    lookupCompany: jest.fn().mockResolvedValue({
      companiesHouseUrl: null,
      natureOfBusiness: null,
      registeredOfficeAddress: null,
    }),
  },
}));

const SHARED_NAME_RESULT = {
  companyName: 'Riverside Practice',
  town: 'Unknown',
  rating: 'Unknown',
  routes: [],
  status: 'Not Found',
  natureOfBusiness: 'Unknown',
  dateGranted: 'Unknown',
  sponsorType: 'Unknown',
  notes: 'We are not sure which company is meant. Choose the company you intended from the matches below.',
  history: [],
  candidates: [
    { name: 'Riverside Practice', town: 'Bristol', route: 'Skilled Worker', status: 'Licensed' },
    { name: 'Riverside Practice', town: 'Leeds', route: 'Student', status: 'Licensed' },
  ],
};

const LEEDS_RESULT = {
  companyName: 'Riverside Practice',
  town: 'Leeds',
  rating: 'Grade A',
  routes: ['Student'],
  status: 'Licensed',
  natureOfBusiness: 'Unknown',
  dateGranted: '2020-01-01',
  sponsorType: 'Worker',
  notes: 'Confirmed in the current UK Register of Licensed Sponsors (GOV.UK).',
  history: [],
};

describe('SponsorChecker town choices', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    jest.clearAllMocks();
  });

  it('test_g3_choosing_a_town_sends_it_and_shows_exact_ambiguity_wording', async () => {
    const user = userEvent.setup();
    (apiClient.checkSponsor as jest.Mock)
      .mockResolvedValueOnce(SHARED_NAME_RESULT)
      .mockResolvedValueOnce(LEEDS_RESULT);
    render(<SponsorChecker />);
    await user.type(screen.getByPlaceholderText(/Acme Solutions Ltd/i), 'Riverside Practice');
    await user.click(screen.getByRole('button', { name: /Verify Licence Status/i }));

    expect(await screen.findByText('More than one organisation has this name. Choose the town.')).toBeInTheDocument();
    expect(screen.getByText(/Bristol.*Skilled Worker/)).toBeInTheDocument();
    expect(screen.getByText(/Leeds.*Student/)).toBeInTheDocument();

    const leedsChoice = screen.getByText(/Leeds.*Student/).closest('button') as HTMLButtonElement;
    await user.click(leedsChoice);
    await waitFor(() =>
      expect(apiClient.checkSponsor).toHaveBeenLastCalledWith('Riverside Practice', 'Leeds')
    );
    expect(await screen.findByText('Riverside Practice (Leeds)')).toBeInTheDocument();
  });

  it.each([
    ['Riverside Practice', 'Inveresk Road, Musselburgh, EH21 7BP', false],
    ['Riverside Practice', '1 High Street, Leeds, LS1 1AA', true],
    ['Riverside Practice Ltd', 'Inveresk Road, Musselburgh, EH21 7BP', true],
  ])('shows the Companies House address for %s at %s: %s', async (companyName, address, shown) => {
    const user = userEvent.setup();
    (apiClient.checkSponsor as jest.Mock).mockResolvedValueOnce({ ...LEEDS_RESULT, companyName });
    (apiClient.lookupCompany as jest.Mock).mockResolvedValueOnce({
      companiesHouseUrl: 'https://find-and-update.company-information.service.gov.uk/company/1',
      natureOfBusiness: ['Test business line'],
      registeredOfficeAddress: address,
    });
    render(<SponsorChecker />);
    await user.type(screen.getByPlaceholderText(/Acme Solutions Ltd/i), companyName);
    await user.click(screen.getByRole('button', { name: /Verify Licence Status/i }));
    await screen.findByText('Active Sponsor Licence');
    if (shown) {
      expect(await screen.findByText(address)).toBeInTheDocument();
    } else {
      await waitFor(() => expect(apiClient.lookupCompany).toHaveBeenCalled());
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(screen.queryByText(address)).not.toBeInTheDocument();
      expect(screen.queryByText('Test business line')).not.toBeInTheDocument();
    }
  });
});
