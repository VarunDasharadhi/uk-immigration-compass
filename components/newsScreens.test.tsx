import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { NewsDashboard } from './NewsDashboard';
import { UpdatesArchivePage } from './UpdatesArchivePage';
import { UpdateDetailModal } from './news/UpdateDetailModal';
import { UpdateCard } from './news/UpdateCard';
import { SimplifierTool } from './SimplifierTool';
import { apiClient } from '../services/apiClient';
import { cacheDelete, cacheKeys } from '../utils/cache';
import { NewsItem, UpdatesResponse } from '../types';

jest.mock('@vercel/analytics', () => ({
  pageview: jest.fn(),
  track: jest.fn(),
}));

jest.mock('../services/apiClient', () => ({
  apiClient: {
    fetchUpdates: jest.fn(),
    fetchUpdatesArchive: jest.fn(),
  },
}));

const fetchUpdatesMock = apiClient.fetchUpdates as jest.Mock;
const fetchUpdatesArchiveMock = apiClient.fetchUpdatesArchive as jest.Mock;

function clearCache() {
  for (const key of cacheKeys()) cacheDelete(key);
}

function makeItem(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    id: 'item-1',
    title: 'Skilled Worker salary update',
    status: 'Active',
    date: '23 December 2026',
    parsedDate: Date.parse('2026-12-23T00:00:00.000Z'),
    category: 'Work',
    summary: 'The salary threshold changes for skilled workers.',
    details: 'Full details of the salary threshold change.',
    impact: 'Employers and skilled workers.',
    nextSteps: 'Check the GOV.UK guidance before applying.',
    timeline: '23 December 2026:Announced; 1 January 2027:Starts',
    searchKeywords: 'skilled worker salary',
    sourceUrl: 'https://www.gov.uk/guidance/skilled-worker',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    officialSources: [
      { title: 'Skilled Worker guidance', url: 'https://www.gov.uk/guidance/skilled-worker' },
    ],
    ...overrides,
  };
}

function makeUpdatesResponse(overrides: Partial<UpdatesResponse> = {}): UpdatesResponse {
  return {
    items: [
      makeItem(),
      makeItem({
        id: 'item-2',
        title: 'Student visa update',
        category: 'Student',
        summary: 'Student visa rules change.',
        details: 'Full details of the student visa change.',
        sourceUrl: 'https://www.gov.uk/guidance/student-visa',
        officialSources: [
          { title: 'Student visa guidance', url: 'https://www.gov.uk/guidance/student-visa' },
        ],
      }),
    ],
    sources: [
      {
        web: {
          uri: 'https://www.gov.uk/guidance/skilled-worker',
          title: 'Skilled Worker guidance',
        },
      },
    ],
    checkedAt: '2026-12-23T12:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  clearCache();
  fetchUpdatesMock.mockResolvedValue(makeUpdatesResponse());
  fetchUpdatesArchiveMock.mockResolvedValue({ items: [] });
});

afterEach(() => {
  cleanup();
  clearCache();
});

test('news page shows heading, three stat tiles, six category pills, cards and verified sources', async () => {
  const { container } = render(
    <MemoryRouter>
      <NewsDashboard />
    </MemoryRouter>
  );

  expect(await screen.findByRole('heading', { name: 'Latest Updates' })).toBeInTheDocument();
  expect(
    screen.getByText('Straight from GOV.UK, checked every day and explained in plain English.')
  ).toBeInTheDocument();

  expect(screen.getByText('live updates tracked')).toBeInTheDocument();
  expect(screen.getByText('categories covered')).toBeInTheDocument();
  expect(screen.getByText('last refresh from official sources')).toBeInTheDocument();

  for (const category of ['All', 'Work', 'Student', 'Family', 'Asylum', 'General']) {
    expect(screen.getByRole('button', { name: category })).toBeInTheDocument();
  }

  expect(screen.getByText('Skilled Worker salary update')).toBeInTheDocument();
  expect(screen.getByText('Student visa update')).toBeInTheDocument();
  expect(screen.getAllByText('Impact').length).toBeGreaterThan(0);
  expect(screen.getAllByText('Timeline').length).toBeGreaterThan(0);
  expect(screen.getByText('Verified Sources')).toBeInTheDocument();
  expect(screen.getByText('Skilled Worker guidance')).toBeInTheDocument();
  expect(screen.getByText('Every update comes from official GOV.UK pages.')).toBeInTheDocument();
  expect(container.querySelector('input[type="email"]')).toBeNull();
});

test('third stat tile formats checkedAt and falls back to Not known', async () => {
  render(
    <MemoryRouter>
      <NewsDashboard />
    </MemoryRouter>
  );

  expect(await screen.findByText('23 Dec 2026')).toBeInTheDocument();
  expect(screen.queryByText('Daily')).not.toBeInTheDocument();
  cleanup();
  clearCache();

  fetchUpdatesMock.mockResolvedValue(makeUpdatesResponse({ checkedAt: undefined }));
  render(
    <MemoryRouter>
      <NewsDashboard />
    </MemoryRouter>
  );

  expect(await screen.findByText('Not known')).toBeInTheDocument();
  expect(screen.queryByText('Daily')).not.toBeInTheDocument();
});

test('no email input anywhere on the news page', async () => {
  const { container } = render(
    <MemoryRouter>
      <NewsDashboard />
    </MemoryRouter>
  );

  await screen.findByRole('heading', { name: 'Latest Updates' });
  expect(container.querySelector('input[type="email"]')).toBeNull();
  expect(container.querySelector('input')).toBeNull();
  expect(container.textContent || '').not.toMatch(/Email alerts/i);
});

test('detail modal shows AI line and only official extra source links', () => {
  const item = makeItem({
    aiWritten: true,
    sourceUrl: 'https://www.gov.uk/guidance/primary-source',
    officialSources: [
      { title: 'Primary source', url: 'https://www.gov.uk/guidance/primary-source' },
      { title: 'Extra GOV.UK source', url: 'https://www.gov.uk/guidance/extra-source' },
      { title: 'Unofficial source', url: 'https://example.com/unofficial' },
    ],
  });

  const { rerender } = render(
    <UpdateDetailModal item={item} officialSources={[]} onClose={() => undefined} />
  );

  expect(
    screen.getAllByText(
      'Written by AI from the official page and can be wrong. Check the original before you act.'
    )
  ).toHaveLength(1);
  const extraLink = screen.getByRole('link', { name: 'Extra GOV.UK source' });
  expect(extraLink).toHaveAttribute('href', 'https://www.gov.uk/guidance/extra-source');
  expect(extraLink).toHaveAttribute('target', '_blank');
  expect(extraLink).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.queryByRole('link', { name: 'Unofficial source' })).not.toBeInTheDocument();

  rerender(
    <UpdateDetailModal
      item={{ ...item, aiWritten: false }}
      officialSources={[]}
      onClose={() => undefined}
    />
  );
  expect(
    screen.queryByText(
      'Written by AI from the official page and can be wrong. Check the original before you act.'
    )
  ).not.toBeInTheDocument();
});

test('news page shows the original error box when fetchUpdates rejects with nothing cached', async () => {
  fetchUpdatesMock.mockRejectedValue(new Error('network down'));

  render(
    <MemoryRouter>
      <NewsDashboard />
    </MemoryRouter>
  );

  expect(
    await screen.findByText("We couldn't load the latest updates. Check your connection and try again.")
  ).toBeInTheDocument();
});

test('archive search and category filters narrow the cards and the detail modal opens', async () => {
  const items = [
    makeItem({ id: 'archive-1', title: 'Salary rules update', category: 'Work' }),
    makeItem({
      id: 'archive-2',
      title: 'Student visa archive update',
      category: 'Student',
      summary: 'Student visa archive summary.',
      sourceUrl: 'https://www.gov.uk/guidance/student-archive',
    }),
    makeItem({
      id: 'archive-3',
      title: 'Family visa archive update',
      category: 'Family',
      summary: 'Family visa archive summary.',
      sourceUrl: 'https://www.gov.uk/guidance/family-archive',
    }),
  ];
  fetchUpdatesArchiveMock.mockResolvedValue({ items });

  render(
    <MemoryRouter initialEntries={['/updates/archive']}>
      <UpdatesArchivePage />
    </MemoryRouter>
  );

  expect(await screen.findByText('Student visa archive update')).toBeInTheDocument();
  expect(screen.getByText('Salary rules update')).toBeInTheDocument();
  expect(screen.getByText('Family visa archive update')).toBeInTheDocument();

  const search = screen.getByPlaceholderText('Search past updates...');
  fireEvent.change(search, { target: { value: 'Student' } });

  expect(await screen.findByText('Student visa archive update')).toBeInTheDocument();
  expect(screen.queryByText('Salary rules update')).not.toBeInTheDocument();
  expect(screen.queryByText('Family visa archive update')).not.toBeInTheDocument();

  fireEvent.change(search, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Family' }));

  expect(await screen.findByText('Family visa archive update')).toBeInTheDocument();
  expect(screen.queryByText('Student visa archive update')).not.toBeInTheDocument();
  expect(screen.queryByText('Salary rules update')).not.toBeInTheDocument();

  fireEvent.click(screen.getByText('Family visa archive update'));
  expect(await screen.findByText('Analysis & Context')).toBeInTheDocument();
  expect(screen.getByText('Family visa archive summary.')).toBeInTheDocument();
});

test('jargon buster has no textarea and links to a regulated adviser on GOV.UK', () => {
  const { container } = render(<SimplifierTool />);

  expect(screen.getByRole('heading', { name: 'Legal Jargon Buster' })).toBeInTheDocument();
  expect(container.querySelector('textarea')).toBeNull();
  expect(
    container.textContent || ''
  ).toContain(
    "Received a confusing Home Office letter, or stuck on a clause you can't unpick? This tool is switched off for now, but a regulated adviser can help."
  );
  expect(container.textContent || '').toContain('Help with a letter');
  const link = screen.getByRole('link', { name: 'find a regulated immigration adviser' });
  expect(link).toHaveAttribute('href', 'https://www.gov.uk/find-an-immigration-adviser');
});


test('test_f11_update_card_full_text_button_is_always_visible_and_opens_once', () => {
  const onClick = jest.fn();
  const { rerender } = render(
    <UpdateCard item={makeItem({ pointCount: 4 })} onClick={onClick} />
  );
  const button = screen.getByRole('button', { name: 'Read all 4 points' });
  expect(button).toHaveAttribute('type', 'button');
  expect(button.className).toContain('text-blue-600');
  expect(button.className).not.toContain('opacity-0');
  fireEvent.click(button);
  expect(onClick).toHaveBeenCalledTimes(1);

  rerender(<UpdateCard item={makeItem({ pointCount: 2 })} onClick={onClick} />);
  const details = screen.getByRole('button', { name: 'View full details' });
  expect(details).toHaveAttribute('type', 'button');
  fireEvent.click(details);
  expect(onClick).toHaveBeenCalledTimes(2);
});
