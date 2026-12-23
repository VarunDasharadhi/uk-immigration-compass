/** @jest-environment node */
jest.mock('../../services/aiService.js', () => ({
  refreshPetitions: jest.fn(),
  refreshSponsorRegister: jest.fn(),
  refreshAllHistoryBuckets: jest.fn(),
}));
jest.mock('../../services/news/run.js', () => ({ runNews: jest.fn() }));
jest.mock('../../services/cache.js', () => ({
  getFresh: jest.fn(),
  set: jest.fn(),
}));

import handler from '../../api/cron/refresh.js';
import * as aiService from '../../services/aiService.js';
import * as cache from '../../services/cache.js';
import { runNews } from './run.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

const refreshPetitions = aiService.refreshPetitions as jest.Mock;
const refreshSponsorRegister = aiService.refreshSponsorRegister as jest.Mock;
const refreshAllHistoryBuckets = aiService.refreshAllHistoryBuckets as jest.Mock;
const runNewsMock = runNews as jest.Mock;
const getFreshMock = cache.getFresh as jest.Mock;
const setMock = cache.set as jest.Mock;

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

function resetMocks() {
  refreshPetitions.mockReset().mockResolvedValue({});
  refreshSponsorRegister.mockReset().mockResolvedValue(undefined);
  refreshAllHistoryBuckets.mockReset().mockResolvedValue(undefined);
  runNewsMock.mockReset().mockResolvedValue({
    added: 0,
    merged: 0,
    written: 0,
    held: 0,
    skipped: null,
  });
  getFreshMock.mockReset().mockResolvedValue({});
  setMock.mockReset().mockResolvedValue(undefined);
}

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
});

test('test_10_cron_step_news_runs_only_news_all_steps_run_without_it_and_wrong_secret_is_401', async () => {
  process.env.CRON_SECRET = 'test-secret';
  resetMocks();

  const wrong = mockRes();
  await handler(
    { headers: { authorization: 'Bearer wrong' }, query: { step: 'news' } } as any,
    wrong as any
  );
  expect(wrong.status).toHaveBeenCalledWith(401);
  expect(runNewsMock).not.toHaveBeenCalled();
  expect(refreshPetitions).not.toHaveBeenCalled();

  resetMocks();
  const allRes = mockRes();
  await handler({ headers: { authorization: 'Bearer test-secret' } } as any, allRes as any);
  expect(allRes.status).not.toHaveBeenCalledWith(500);
  expect(refreshPetitions).toHaveBeenCalledTimes(1);
  expect(refreshSponsorRegister).toHaveBeenCalledTimes(1);
  expect(refreshAllHistoryBuckets).toHaveBeenCalledTimes(1);
  expect(runNewsMock).toHaveBeenCalledTimes(1);
  const allWritten = setMock.mock.calls.map(call => call[1]);
  expect(allWritten.some(value => value && value.news)).toBe(true);

  resetMocks();
  const newsOnlyRes = mockRes();
  await handler(
    { headers: { authorization: 'Bearer test-secret' }, query: { step: 'news' } } as any,
    newsOnlyRes as any
  );
  expect(newsOnlyRes.status).not.toHaveBeenCalledWith(500);
  expect(refreshPetitions).not.toHaveBeenCalled();
  expect(refreshSponsorRegister).not.toHaveBeenCalled();
  expect(refreshAllHistoryBuckets).not.toHaveBeenCalled();
  expect(runNewsMock).toHaveBeenCalledTimes(1);
  expect(setMock).toHaveBeenCalledTimes(1);
  expect(setMock.mock.calls[0][1]).toEqual(
    expect.objectContaining({ news: expect.any(String) })
  );

  resetMocks();
  runNewsMock.mockResolvedValue({
    added: 0,
    merged: 0,
    written: 0,
    held: 0,
    skipped: 'preview',
  });
  const skippedRes = mockRes();
  await handler(
    { headers: { authorization: 'Bearer test-secret' }, query: { step: 'news' } } as any,
    skippedRes as any
  );
  expect(setMock).not.toHaveBeenCalled();
});

test('test_f5_refresh_passes_its_handler_start_time_to_run_news', async () => {
  process.env.CRON_SECRET = 'test-secret';
  resetMocks();
  const before = Date.now();
  const res = mockRes();
  await handler(
    { headers: { authorization: 'Bearer test-secret' }, query: { step: 'news' } } as any,
    res as any
  );
  expect(runNewsMock).toHaveBeenCalledTimes(1);
  const options = runNewsMock.mock.calls[0][0];
  expect(options.startedAt).toBeInstanceOf(Date);
  expect(options.startedAt.getTime()).toBeGreaterThanOrEqual(before);
  expect(options.startedAt.getTime()).toBeLessThanOrEqual(Date.now());
});

test('test_f7_cron_counts_only_null_time_budget_and_max_units_as_news_success', async () => {
  process.env.CRON_SECRET = 'test-secret';
  for (const skipped of ['cap', 'locked', 'storage-error', 'no-key']) {
    resetMocks();
    runNewsMock.mockResolvedValue({
      added: 0,
      merged: 0,
      written: 0,
      held: 0,
      skipped,
    });
    const res = mockRes();
    await handler(
      { headers: { authorization: 'Bearer test-secret' }, query: { step: 'news' } } as any,
      res as any
    );
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(setMock).not.toHaveBeenCalled();
  }
  for (const skipped of [null, 'time-budget', 'max-units']) {
    resetMocks();
    runNewsMock.mockResolvedValue({
      added: 0,
      merged: 0,
      written: 0,
      held: 0,
      skipped,
    });
    const res = mockRes();
    await handler(
      { headers: { authorization: 'Bearer test-secret' }, query: { step: 'news' } } as any,
      res as any
    );
    expect(setMock).toHaveBeenCalledTimes(1);
    expect(setMock.mock.calls[0][1]).toEqual(
      expect.objectContaining({ news: expect.any(String) })
    );
  }
});
