import { cleanup, render, screen } from '@testing-library/react';
jest.mock('../data/news-models.json', () => ({
  __esModule: true,
  default: { freeWriters: [] as string[], freeCheckers: [] as string[], claudeWriter: true },
}));

import modelsConfig from '../data/news-models.json';
import { PrivacyPolicy } from './PrivacyPolicy';

const config = modelsConfig as unknown as {
  freeWriters: string[];
  freeCheckers: string[];
  claudeWriter: boolean;
};

afterEach(() => {
  cleanup();
  config.freeWriters = [];
  config.freeCheckers = [];
  config.claudeWriter = true;
});

test('test_8_privacy_sentence_names_cloudflare_only_when_cf_model_is_listed', () => {
  config.freeWriters = [];
  config.freeCheckers = [];
  render(<PrivacyPolicy />);
  const anthropicOnly = screen.getByText(/public GOV\.UK text is sent/);
  expect(anthropicOnly.textContent).toBe(
    'For the nightly news summaries: public GOV.UK text is sent to Anthropic, an AI company, to write the plain English summaries, check them and spot two pages about the same change. No visitor data is sent for this.'
  );
  expect(anthropicOnly.textContent).not.toContain('Cloudflare');
  expect(anthropicOnly.textContent).not.toContain('OpenRouter');
  cleanup();

  config.freeWriters = ['@cf/qwen/qwen3.8-27b'];
  render(<PrivacyPolicy />);
  const withCloudflare = screen.getByText(/public GOV\.UK text is sent/);
  expect(withCloudflare.textContent).toBe(
    'For the nightly news summaries: public GOV.UK text is sent to Anthropic and Cloudflare to write the plain English summaries, check them and spot two pages about the same change. No visitor data is sent for this.'
  );
  cleanup();

  config.freeWriters = [];
  config.freeCheckers = ['z-ai/glm-5.3:free'];
  render(<PrivacyPolicy />);
  const withOpenRouter = screen.getByText(/public GOV\.UK text is sent/);
  expect(withOpenRouter.textContent).toBe(
    'For the nightly news summaries: public GOV.UK text is sent to Anthropic and OpenRouter to write the plain English summaries, check them and spot two pages about the same change. No visitor data is sent for this.'
  );
});

test('test_f12_privacy_names_the_sponsor_history_source', () => {
  render(<PrivacyPolicy />);
  expect(
    screen.getByText(/licensed-sponsors-uk\.com, a site not\s+run by the government/i)
  ).toBeInTheDocument();
});
