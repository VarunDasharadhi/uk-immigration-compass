import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OfficialNews } from './OfficialNews';
import { apiClient } from '../services/apiClient';

jest.mock('../services/apiClient', () => ({
  apiClient: {
    fetchOfficialNews: jest.fn(),
  },
}));

const mockFetchOfficialNews = apiClient.fetchOfficialNews as jest.Mock;

const errorMessage = 'We could not reach GOV.UK just now. Please try again shortly.';

function makeNews(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const day = String(31 - index).padStart(2, '0');
    return {
      title: `Official news item ${n}`,
      summary: `Official summary ${n}`,
      date: `2026-03-${day}T12:00:00Z`,
      url: `https://www.gov.uk/government/news/item-${n}`,
      type: 'News story',
    };
  });
}

const RULES = [
  {
    title: 'Statement of changes to the Immigration Rules',
    date: '2026-01-02T12:00:00Z',
    url: 'https://www.gov.uk/government/publications/rules-change',
  },
  {
    title: 'Second rules change',
    date: '2026-02-14T12:00:00Z',
    url: 'https://www.gov.uk/government/publications/rules-change-2',
  },
];

const SAMPLE = {
  news: makeNews(12),
  rules: RULES,
  checkedAt: '2026-12-23T06:05:00.000Z',
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

test('test_4_page_shows_rules_and_news_with_dates_and_links_10_then_more', async () => {
  mockFetchOfficialNews.mockResolvedValue(SAMPLE);
  const { container } = render(<OfficialNews />);

  expect(
    await screen.findByRole('heading', { name: 'Changes to the Immigration Rules' })
  ).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Latest news' })).toBeInTheDocument();

  expect(
    screen.getByText(
      'Titles and official summaries are copied word for word from GOV.UK. Read from GOV.UK at 06:05, 23 December 2026.',
      { normalizer: value => value.replace(/\s+/g, ' ').trim() }
    )
  ).toBeInTheDocument();

  const ruleLink = screen.getByRole('link', {
    name: 'Statement of changes to the Immigration Rules',
  });
  expect(ruleLink).toHaveAttribute(
    'href',
    'https://www.gov.uk/government/publications/rules-change'
  );
  expect(ruleLink).toHaveAttribute('target', '_blank');
  expect(ruleLink).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.getByText('Updated on GOV.UK 2 January 2026')).toBeInTheDocument();
  expect(screen.getByText('Updated on GOV.UK 14 February 2026')).toBeInTheDocument();

  expect(screen.getByText('Official news item 1')).toBeInTheDocument();
  expect(screen.getByText('Official news item 10')).toBeInTheDocument();
  expect(screen.queryByText('Official news item 11')).not.toBeInTheDocument();
  expect(screen.queryByText('Official news item 12')).not.toBeInTheDocument();
  expect(screen.getAllByText('News story').length).toBeGreaterThan(0);
  expect(screen.getByText('31 March 2026')).toBeInTheDocument();
  expect(screen.getByText('Official summary 1')).toBeInTheDocument();

  const newsLink = screen.getByRole('link', { name: 'Official news item 1' });
  expect(newsLink).toHaveAttribute('href', 'https://www.gov.uk/government/news/item-1');
  expect(newsLink).toHaveAttribute('target', '_blank');
  expect(newsLink).toHaveAttribute('rel', 'noopener noreferrer');

  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(screen.getByText('Official news item 11')).toBeInTheDocument();
  expect(screen.getByText('Official news item 12')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  expect(container.textContent || '').not.toMatch(/daily/i);
});

test('test_5_error_shows_message_and_govuk_link_with_no_items', async () => {
  mockFetchOfficialNews.mockRejectedValue({ message: errorMessage });
  const { container } = render(<OfficialNews />);

  expect(await screen.findByText(errorMessage)).toBeInTheDocument();
  const fallback = screen.getByRole('link', { name: /Search immigration news on GOV.UK/ });
  expect(fallback).toHaveAttribute(
    'href',
    'https://www.gov.uk/search/news-and-communications?organisations%5B%5D=uk-visas-and-immigration'
  );
  expect(fallback).toHaveAttribute('target', '_blank');
  expect(fallback).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.queryByRole('heading', { name: 'Latest news' })).not.toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Changes to the Immigration Rules' })).not.toBeInTheDocument();
  expect(container.querySelectorAll('li')).toHaveLength(0);
  expect(container.textContent || '').not.toContain('Official news item');
});

test('test_6_non_govuk_url_is_never_rendered_as_a_link', async () => {
  mockFetchOfficialNews.mockResolvedValue({
    news: [
      {
        title: 'Bad news url',
        summary: 'No link here',
        date: '2026-03-10T12:00:00Z',
        url: 'https://www.gov.uk.example.com/news',
        type: 'News story',
      },
      {
        title: 'Good news url',
        summary: 'Has link',
        date: '2026-03-09T12:00:00Z',
        url: 'https://www.gov.uk/government/news/good',
        type: 'News story',
      },
    ],
    rules: [
      {
        title: 'Bad rule url',
        date: '2026-01-02T12:00:00Z',
        url: 'https://example.com/rules',
      },
    ],
    checkedAt: '2026-12-23T06:05:00.000Z',
  });
  render(<OfficialNews />);

  const badNews = await screen.findByText('Bad news url');
  expect(badNews.closest('a')).toBeNull();
  const badRule = screen.getByText('Bad rule url');
  expect(badRule.closest('a')).toBeNull();

  const goodLink = screen.getByRole('link', { name: 'Good news url' });
  expect(goodLink).toHaveAttribute('href', 'https://www.gov.uk/government/news/good');
  expect(screen.queryByRole('link', { name: 'Bad news url' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Bad rule url' })).not.toBeInTheDocument();
});

test('test_7_no_official_news_text_says_paused_or_daily', async () => {
  mockFetchOfficialNews.mockResolvedValue(SAMPLE);
  const { container } = render(<OfficialNews />);
  await waitFor(() => {
    expect(screen.getByRole('heading', { name: 'Latest news' })).toBeInTheDocument();
  });
  const text = container.textContent || '';
  expect(text).not.toMatch(/paused/i);
  expect(text).not.toMatch(/daily/i);
});
