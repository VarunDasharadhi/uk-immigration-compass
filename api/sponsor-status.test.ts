const mockCheckSponsor = jest.fn();
const mockEnsureLoaded = jest.fn();
const mockGetSponsorDataStamp = jest.fn();

jest.mock('../services/aiService.js', () => ({
  checkSponsor: (...args: any[]) => mockCheckSponsor(...args),
  ensureSponsorDataLoaded: (...args: any[]) => mockEnsureLoaded(...args),
  SPONSOR_REGISTER_UNAVAILABLE_MESSAGE: 'unavailable',
  getSponsorDataStamp: (...args: any[]) => mockGetSponsorDataStamp(...args),
}));

const mockCheckRateLimit = jest.fn();
jest.mock('../services/rateLimit.js', () => ({
  checkRateLimit: (...args: any[]) => mockCheckRateLimit(...args),
  clientKey: () => 'test-ip',
}));

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn();
  return res;
}

describe('/api/sponsor-status town handling', () => {
  beforeEach(() => {
    mockCheckSponsor.mockReset();
    mockEnsureLoaded.mockReset();
    mockEnsureLoaded.mockResolvedValue(undefined);
    mockGetSponsorDataStamp.mockReset().mockResolvedValue(null);
    mockCheckRateLimit.mockReset();
    mockCheckRateLimit.mockResolvedValue({ allowed: true, remaining: 10 });
  });

  it('test_g3_route_passes_trimmed_town_to_check_sponsor', async () => {
    mockCheckSponsor.mockResolvedValue({ companyName: 'Acme Ltd', status: 'Licensed' });
    const { default: handler } = await import('./sponsor-status.js');
    const req: any = { query: { companyName: 'Acme Ltd', town: '  Leeds  ' }, headers: {} };
    const res = mockRes();
    await handler(req, res);
    expect(mockCheckSponsor).toHaveBeenCalledWith('Acme Ltd', 'Leeds');
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('test_g3_route_rejects_a_town_longer_than_100_characters', async () => {
    const { default: handler } = await import('./sponsor-status.js');
    const req: any = { query: { companyName: 'Acme Ltd', town: 'x'.repeat(101) }, headers: {} };
    const res = mockRes();
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockCheckSponsor).not.toHaveBeenCalled();
  });

  it('test_g3_route_rejects_a_company_name_longer_than_200_characters', async () => {
    const { default: handler } = await import('./sponsor-status.js');
    const req: any = { query: { companyName: 'x'.repeat(201) }, headers: {} };
    const res = mockRes();
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'companyName query param must be 200 characters or fewer',
    });
    expect(mockCheckSponsor).not.toHaveBeenCalled();
    expect(mockGetSponsorDataStamp).not.toHaveBeenCalled();
  });

  it('test_g3_route_accepts_a_company_name_of_exactly_200_characters', async () => {
    mockCheckSponsor.mockResolvedValue({ companyName: 'x'.repeat(200), status: 'Not Found' });
    const { default: handler } = await import('./sponsor-status.js');
    const req: any = { query: { companyName: 'x'.repeat(200) }, headers: {} };
    const res = mockRes();
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('test_g4_route_reads_the_stamp_before_working_out_the_answer', async () => {
    const events: string[] = [];
    mockGetSponsorDataStamp.mockImplementation(async () => {
      events.push('stamp');
      return null;
    });
    mockCheckSponsor.mockImplementation(async () => {
      events.push('answer');
      return { companyName: 'Acme Ltd', status: 'Licensed' };
    });
    const { default: handler } = await import('./sponsor-status.js');
    const req: any = { query: { companyName: 'Acme Ltd' }, headers: {} };
    const res = mockRes();
    await handler(req, res);
    expect(events).toEqual(['stamp', 'answer']);
  });
});
