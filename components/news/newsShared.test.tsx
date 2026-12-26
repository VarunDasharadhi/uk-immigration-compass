import { render, screen } from '@testing-library/react';
import { StatusBadge } from './newsShared';

test('a laid rule change has its own badge, not the grey one for unknown words', () => {
  render(<StatusBadge status="Laid" />);
  const badge = screen.getByText('Laid');
  expect(badge.className).toContain('text-blue-700');
  expect(badge).toHaveAttribute('title', 'Laid before Parliament. Not in force yet.');
});

test('an Act, or an answer cached before the change, still shows a Passed badge', () => {
  render(<StatusBadge status="Passed" />);
  expect(screen.getByText('Passed').className).toContain('text-blue-700');
  expect(screen.getByText('Passed')).not.toHaveAttribute('title');
});
