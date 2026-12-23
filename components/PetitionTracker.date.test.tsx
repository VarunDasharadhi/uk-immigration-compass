import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { PetitionTracker } from './PetitionTracker';
import { apiClient } from '../services/apiClient';
import { cacheDelete } from '../utils/cache';
import { ThemeProvider } from '../contexts/ThemeContext';
import App from '../App';

jest.mock('@vercel/analytics/react', () => ({
  Analytics: () => null,
  track: jest.fn(),
}));

jest.mock('@vercel/analytics', () => ({
  pageview: jest.fn(),
  track: jest.fn(),
}));

jest.mock('../services/apiClient', () => ({
  apiClient: {
    fetchPetitions: jest.fn(),
    fetchUpdates: jest.fn(),
    fetchUpdatesArchive: jest.fn(),
    fetchSponsorChanges: jest.fn(),
    fetchSponsorDirectory: jest.fn(),
    fetchSponsorNews: jest.fn(),
    checkSponsor: jest.fn(),
    lookupCompany: jest.fn(),
  },
}));

const fetchPetitionsMock = apiClient.fetchPetitions as jest.Mock;
const fetchUpdatesMock = apiClient.fetchUpdates as jest.Mock;
const fetchUpdatesArchiveMock = apiClient.fetchUpdatesArchive as jest.Mock;

function dayString(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);
}

function sampleResult(signatureHistory: { date: string; total: number }[]) {
  return {
    petitions: [
      {
        id: 'pet-1',
        title: 'Visa reform petition',
        summary: 'Summary',
        signatures: 5000,
        status: 'Open',
        isActive: true,
        url: 'https://petition.parliament.uk/petitions/1',
      },
    ],
    sources: [],
    signatureHistory,
  };
}

async function renderAppAt(path: string) {
  window.history.replaceState(null, '', path);
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(
      <ThemeProvider>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </ThemeProvider>
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return result as ReturnType<typeof render>;
}

beforeEach(() => {
  jest.clearAllMocks();
  cacheDelete('petitions');
  fetchUpdatesMock.mockResolvedValue({
    items: [],
    sources: [],
    checkedAt: '2026-12-23T12:00:00.000Z',
  });
  fetchUpdatesArchiveMock.mockResolvedValue({ items: [] });
  fetchPetitionsMock.mockResolvedValue(sampleResult([]));
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  cacheDelete('petitions');
  window.history.replaceState(null, '', '/');
});

test('test_1_count_date_shows_in_subtitle_from_last_signature_history_entry', async () => {
  fetchPetitionsMock.mockResolvedValue(
    sampleResult([
      { date: '2026-12-20', total: 100 },
      { date: '2026-12-23', total: 200 },
    ])
  );
  render(<PetitionTracker />);

  expect(
    await screen.findByText(
      "UK Parliament, counted 23 December 2026: every petition's journey, checkpoint by checkpoint"
    )
  ).toBeInTheDocument();
  expect(screen.queryByText(/Signature counts as of/)).not.toBeInTheDocument();
  expect(screen.getByText('Parliament Data')).toBeInTheDocument();
});

test('test_2_old_counts_change_the_right_hand_line', async () => {
  const threeDaysAgo = dayString(3);
  fetchPetitionsMock.mockResolvedValue(sampleResult([{ date: threeDaysAgo, total: 200 }]));
  render(<PetitionTracker />);

  expect(
    await screen.findByText('From UK Parliament data, not updated lately')
  ).toBeInTheDocument();
  expect(
    screen.getByText(/^UK Parliament, counted .+: every petition's journey, checkpoint by checkpoint$/)
  ).toBeInTheDocument();
});

test('test_3_no_count_date_uses_plain_subtitle_and_no_old_warning', async () => {
  fetchPetitionsMock.mockResolvedValue(sampleResult([]));
  render(<PetitionTracker />);

  expect(
    await screen.findByText(
      "UK Parliament: every petition's journey, checkpoint by checkpoint"
    )
  ).toBeInTheDocument();
  expect(screen.queryByText(/counted/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Signature counts as of/)).not.toBeInTheDocument();
  expect(screen.getByText('From UK Parliament data')).toBeInTheDocument();
});

test('test_4_no_live_wording_on_news_petitions_or_index', async () => {
  fetchPetitionsMock.mockResolvedValue(
    sampleResult([{ date: '2026-12-23', total: 200 }])
  );
  const news = await renderAppAt('/');
  await waitFor(() => {
    expect(screen.getByRole('heading', { name: 'Latest Updates' })).toBeInTheDocument();
  });
  expect(news.container.textContent || '').not.toMatch(/\blive\b/i);
  expect(document.title).not.toMatch(/\blive\b/i);
  for (const meta of Array.from(document.querySelectorAll('meta'))) {
    expect(meta.getAttribute('content') || '').not.toMatch(/\blive\b/i);
  }
  cleanup();

  const petitions = await renderAppAt('/#/petitions');
  await waitFor(() => {
    expect(screen.getByText(/every petition's journey/)).toBeInTheDocument();
  });
  expect(petitions.container.textContent || '').not.toMatch(/\blive\b/i);
  expect(document.title).not.toMatch(/\blive\b/i);
  for (const meta of Array.from(document.querySelectorAll('meta'))) {
    expect(meta.getAttribute('content') || '').not.toMatch(/\blive\b/i);
  }

  const indexHtml = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
  expect(indexHtml).not.toMatch(/\blive\b/i);
});


test('test_13_petition_count_label_unknown_fresh_and_old_dates', async () => {
  fetchPetitionsMock.mockResolvedValue(sampleResult([]));
  render(<PetitionTracker />);
  expect(await screen.findByText('From UK Parliament data')).toBeInTheDocument();
  cleanup();

  fetchPetitionsMock.mockResolvedValue(sampleResult([{ date: dayString(0), total: 200 }]));
  render(<PetitionTracker />);
  expect(await screen.findByText('Updated daily from UK Parliament data')).toBeInTheDocument();
  cleanup();

  fetchPetitionsMock.mockResolvedValue(sampleResult([{ date: dayString(4), total: 200 }]));
  render(<PetitionTracker />);
  expect(await screen.findByText('From UK Parliament data, not updated lately')).toBeInTheDocument();
  cleanup();
});
