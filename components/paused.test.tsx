import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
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
    fetchUpdates: jest.fn().mockResolvedValue({
      items: [],
      sources: [],
      checkedAt: '2026-12-23T12:00:00.000Z',
    }),
    fetchUpdatesArchive: jest.fn().mockResolvedValue({ items: [] }),
    fetchSponsorChanges: jest.fn().mockResolvedValue({ date: '', addedTotal: 0, removedTotal: 0, items: [] }),
    fetchSponsorDirectory: jest.fn().mockResolvedValue({
      total: 0,
      page: 1,
      pageSize: 24,
      items: [],
      industries: [],
      routes: [],
      mapGeneratedAt: null,
    }),
    fetchSponsorNews: jest.fn().mockResolvedValue([]),
    fetchPetitions: jest.fn().mockResolvedValue({
      petitions: [],
      sources: [],
      signatureHistory: [],
    }),
    simplifyText: jest.fn(),
    checkSponsor: jest.fn(),
    lookupCompany: jest.fn(),
  },
}));

const fetchMock = jest.fn();
const originalFetch = global.fetch;
const hadFetch = Object.prototype.hasOwnProperty.call(global, 'fetch');

async function renderAt(path: string) {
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

function renderPrerenderOutput() {
  const root = mkdtempSync(join(tmpdir(), 'paused-prerender-'));
  const distDir = join(root, 'dist');
  mkdirSync(distDir, { recursive: true });
  writeFileSync(
    join(distDir, 'index.html'),
    readFileSync(resolve(process.cwd(), 'index.html'), 'utf8'),
    'utf8'
  );
  writeFileSync(
    join(distDir, 'sitemap.xml'),
    readFileSync(resolve(process.cwd(), 'public', 'sitemap.xml'), 'utf8'),
    'utf8'
  );
  const result = spawnSync(
    process.execPath,
    [resolve(process.cwd(), 'scripts', 'generate-archive-prerender.mjs')],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ARCHIVE_PRERENDER_DIST_DIR: distDir,
        // Nothing listens here: the page shell is tested, not today's live news.
        ARCHIVE_SOURCE_URL: 'http://127.0.0.1:1/',
      },
      encoding: 'utf8',
    }
  );
  expect(result.status).toBe(0);
  const output = readFileSync(join(distDir, 'updates', 'archive', 'index.html'), 'utf8');
  return {
    output,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({}),
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  if (hadFetch) global.fetch = originalFetch;
  else delete (global as any).fetch;
});

test('test_1_no_page_says_news_is_paused', async () => {
  for (const path of [
    '/',
    '/#/sponsors',
    '/#/jargon-buster',
    '/#/privacy',
    '/#/terms',
  ]) {
    const { container } = await renderAt(path);
    expect(container.textContent || '').not.toMatch(/news is paused/i);
    expect(container.textContent || '').not.toMatch(/Last updated: 30 November 2026/i);
    cleanup();
  }

  const archive = await renderAt('/updates/archive');
  expect(archive.container.textContent || '').not.toMatch(/news is paused/i);
  expect(archive.container.textContent || '').not.toMatch(/Last updated: 30 November 2026/i);
  cleanup();

  for (const file of ['index.html', 'metadata.json', 'public/sitemap.xml']) {
    const contents = readFileSync(resolve(process.cwd(), file), 'utf8');
    expect(contents).not.toMatch(/news is paused/i);
    expect(contents).not.toMatch(/Last updated: 30 November 2026/i);
  }

  const prerender = renderPrerenderOutput();
  try {
    expect(prerender.output).not.toMatch(/news is paused/i);
    expect(prerender.output).not.toMatch(/Last updated: 30 November 2026/i);
  } finally {
    prerender.cleanup();
  }
});

test('test_2_restored_news_and_archive_screens', async () => {
  const news = await renderAt('/');
  expect(screen.getByRole('heading', { name: 'Latest Updates' })).toBeInTheDocument();
  expect(news.container.textContent || '').toContain(
    'Straight from GOV.UK, checked every day and explained in plain English.'
  );
  expect(news.container.textContent || '').toContain('Verified Sources');
  cleanup();

  const archive = await renderAt('/updates/archive');
  expect(screen.getByRole('heading', { name: 'Update Archive' })).toBeInTheDocument();
  expect(archive.container.textContent || '').toContain(
    'Immigration updates from GOV.UK over the past year, searchable and organised by category.'
  );
  expect(archive.container.textContent || '').not.toMatch(/news is paused/i);
});

test('test_3_no_status_cards_or_feed_fetch', async () => {
  const news = await renderAt('/');
  const newsText = news.container.textContent || '';
  expect(newsText).not.toContain('Proposed');
  expect(newsText).not.toContain('Active');
  expect(newsText).not.toContain('Passed');
  expect(newsText).not.toContain('Laid');
  expect(fetchMock.mock.calls.map(call => String(call[0])).join(' ')).not.toMatch(/\/api\/updates/);
  cleanup();

  fetchMock.mockClear();
  const archive = await renderAt('/updates/archive');
  const archiveText = archive.container.textContent || '';
  expect(archiveText).not.toContain('Proposed');
  expect(archiveText).not.toContain('Active');
  expect(archiveText).not.toContain('Passed');
  expect(archiveText).not.toContain('Laid');
  expect(fetchMock.mock.calls.map(call => String(call[0])).join(' ')).not.toMatch(/\/api\/updates/);
  cleanup();

  const prerender = renderPrerenderOutput();
  try {
    expect(prerender.output).not.toContain('Proposed');
    expect(prerender.output).not.toContain('Active');
    expect(prerender.output).not.toContain('Passed');
    expect(prerender.output).not.toContain('Laid');
  } finally {
    prerender.cleanup();
  }
});

test('test_4_letter_page_is_back', async () => {
  fetchMock.mockClear();
  const { container } = await renderAt('/#/jargon-buster');
  expect(screen.getByRole('heading', { name: 'Legal Jargon Buster' })).toBeInTheDocument();
  expect(container.textContent || '').toContain(
    "Received a confusing Home Office letter, or stuck on a clause you can't unpick? Paste it below and we'll turn the legalese into plain, human English."
  );
  expect(container.textContent || '').toContain('Official text');
  expect(container.textContent || '').toContain('0 of 8000 characters');
  expect(container.textContent || '').toContain(
    'Remove your name, reference numbers and address first. The text is sent to Anthropic, an AI company, to write the explanation. We do not store it.'
  );
  expect(container.querySelector('textarea')).not.toBeNull();
  expect(container.querySelector('input')).toBeNull();
  expect(container.textContent || '').not.toContain('switched off');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('test_5_no_email_input_on_news', async () => {
  const { container } = await renderAt('/');
  expect(container.querySelector('input[type="email"]')).toBeNull();
  expect(container.querySelector('input')).toBeNull();
  expect(container.querySelector('textarea')).toBeNull();
  expect(container.textContent || '').not.toMatch(/Email alerts/i);
});

test('test_6_privacy_says_sign_up_addresses_are_deleted', async () => {
  const { container } = await renderAt('/#/privacy');
  const text = container.textContent || '';
  expect(text).toContain('Email sign-ups are closed, and we no longer hold any sign-up addresses.');
  expect(text).toContain('have deleted every sign-up address from our database');
  expect(text).not.toContain('we still hold');
  expect(text).not.toMatch(/we do not collect names, emails/i);
  expect(text).not.toMatch(/none is collected/i);
  expect(text).not.toMatch(/No selling or sharing of personal data/i);
});
