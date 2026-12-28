import { cleanup, render, screen } from '@testing-library/react';
import { TermsOfService } from './TermsOfService';

afterEach(() => {
  cleanup();
});

test('terms state the site is for adults and show the last updated date', () => {
  render(<TermsOfService />);
  expect(screen.getByText('This site is for adults, 18 and over.')).toBeInTheDocument();
  expect(screen.getByText('Last updated 28 December 2026')).toBeInTheDocument();
});
