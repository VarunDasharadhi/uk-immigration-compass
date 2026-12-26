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

    expect(await screen.findByText('Several sponsors have this name. Choose the town.')).toBeInTheDocument();
    expect(screen.getByText(/Bristol.*Skilled Worker/)).toBeInTheDocument();
    expect(screen.getByText(/Leeds.*Student/)).toBeInTheDocument();

    const leedsChoice = screen.getByText(/Leeds.*Student/).closest('button') as HTMLButtonElement;
    await user.click(leedsChoice);
    await waitFor(() =>
      expect(apiClient.checkSponsor).toHaveBeenLastCalledWith('Riverside Practice', 'Leeds')
    );
    expect(await screen.findByText('Riverside Practice (Leeds)')).toBeInTheDocument();
  });

  const search = async (name: string, answer: unknown) => {
    const user = userEvent.setup();
    (apiClient.checkSponsor as jest.Mock).mockResolvedValueOnce(answer);
    render(<SponsorChecker />);
    await user.type(screen.getByPlaceholderText(/Acme Solutions Ltd/i), name);
    await user.click(screen.getByRole('button', { name: /Verify Licence Status/i }));
  };

  it('an unsure answer never says Not Found or Unknown, and says things once', async () => {
    await search('Riverside Practice', SHARED_NAME_RESULT);
    expect(await screen.findByRole('heading', { name: 'Riverside Practice' })).toBeInTheDocument();
    expect(screen.queryByText(/Not Found/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Unknown/)).not.toBeInTheDocument();
    expect(screen.queryByText(/We are not sure/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Possible match/)).not.toBeInTheDocument();
    expect(screen.getAllByText(/Choose the/)).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /Riverside Practice.*Licensed/ })).toHaveLength(2);
  });

  it.each([
    ['First observed on the UK Register of Licensed Sponsors (exact grant date unknown).', 'On the register since at least', 'On the register'],
    ['Added to the UK Register of Licensed Sponsors.', 'Date Granted', 'Granted'],
  ])('labels the date by what is known: %s', async (details, label, badge) => {
    await search('Riverside Practice', {
      ...LEEDS_RESULT,
      dateGranted: '2022-02-08',
      history: [{ date: '2022-02-08', status: 'Granted', details }],
    });
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.getByText(badge)).toBeInTheDocument();
  });

  it('labels the date shown, not the first event in the history', async () => {
    const seen = { date: '2022-02-08', status: 'Granted', details: 'First observed on the register.' };
    const gone = { date: '2023-01-01', status: 'Revoked', details: 'Removed.' };
    const back = { date: '2025-03-01', status: 'Granted', details: 'Added to the register.' };
    await search('Riverside Practice', { ...LEEDS_RESULT, dateGranted: '2025-03-01', history: [seen, gone, back] });
    expect(await screen.findByText('Date Granted')).toBeInTheDocument();
    expect(screen.queryByText('On the register since at least')).not.toBeInTheDocument();
    expect(screen.getByText('On the register')).toBeInTheDocument();
  });

  it.each([
    ['Revoked', 'Removed from the UK Register of Licensed Sponsors on 2024-06-01.', 'Licence status: Revoked'],
    ['Not Found', 'This matches a trading name rather than the registered company name.', 'Licence status: Not Found'],
    ['Unknown', 'Status could not be read.', 'Leeds'],
  ])('a %s answer keeps its own look', async (status, notes, text) => {
    await search('Riverside Practice', { ...LEEDS_RESULT, status, notes, candidates: SHARED_NAME_RESULT.candidates });
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
    expect(screen.getByText('Riverside Practice (Leeds)')).toBeInTheDocument();
    expect(screen.queryByText(/Several sponsors/)).not.toBeInTheDocument();
  });

  it('does not claim one shared name when the matches have different names', async () => {
    await search('Riverside Practice', {
      ...SHARED_NAME_RESULT,
      candidates: [
        { name: 'Riverside Practice', town: 'Leeds', route: 'Skilled Worker', status: 'Licensed' },
        { name: 'Riverside Practice Ltd', town: 'Leeds', route: 'Student', status: 'Licensed' },
      ],
    });
    expect(
      await screen.findByText('Several sponsors have very similar names. Choose the one you meant.')
    ).toBeInTheDocument();
    expect(screen.queryByText(/have this name/)).not.toBeInTheDocument();
  });

  it('a real not-found answer still shows red Not Found, its details and near matches', async () => {
    await search('Greggs plc', {
      ...SHARED_NAME_RESULT,
      companyName: 'Greggs plc',
      notes: "We couldn't find this company in our records.",
      candidates: [{ name: 'Gregg Ltd', town: 'York', route: 'Skilled Worker', status: 'Licensed' }],
    });
    expect(await screen.findByText('Licence status: Not Found')).toBeInTheDocument();
    expect(screen.getByText('Greggs plc (Unknown)')).toBeInTheDocument();
    expect(screen.getByText("We couldn't find this company in our records.")).toBeInTheDocument();
    expect(screen.getByText('Possible match')).toBeInTheDocument();
    expect(screen.getByText(/No exact entry was found for "Greggs plc"/)).toBeInTheDocument();
    expect(screen.queryByText(/Several sponsors/)).not.toBeInTheDocument();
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
