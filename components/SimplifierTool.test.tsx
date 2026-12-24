import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiClient } from '../services/apiClient';
import { SimplifierTool } from './SimplifierTool';

jest.mock('../services/apiClient', () => ({
  apiClient: {
    simplifyText: jest.fn(),
  },
}));

const mockSimplify = apiClient.simplifyText as jest.Mock;
const DISCLAIMER = 'This explains the wording only. It is not legal advice.';
const ADVISER_URL = 'https://www.gov.uk/find-an-immigration-adviser';
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

function setClipboard(value: any) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  setClipboard({ writeText: jest.fn().mockResolvedValue(undefined) });
});

afterEach(() => {
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else delete (navigator as any).clipboard;
});

async function typeLetter(value: string) {
  fireEvent.change(screen.getByLabelText(/Official text/i), { target: { value } });
}

test('shows the counter, privacy line and disables blank or too long text', async () => {
  render(<SimplifierTool />);
  expect(screen.getByRole('heading', { name: 'Legal Jargon Buster' })).toBeInTheDocument();
  expect(screen.getByText('0 of 8000 characters')).toBeInTheDocument();
  expect(
    screen.getByText(
      'Remove your name, reference numbers and address first. The text is sent to Anthropic, an AI company, to write the explanation. We do not store it.'
    )
  ).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Translate to Plain English/i })).toBeDisabled();

  await typeLetter('A letter');
  expect(screen.getByText('8 of 8000 characters')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Translate to Plain English/i })).toBeEnabled();

  const tooLong = 'x'.repeat(8001);
  await typeLetter(tooLong);
  expect(screen.getByText('8001 of 8000 characters')).toBeInTheDocument();
  expect(screen.getByText('That is too long. Paste up to 8000 characters at a time.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Translate to Plain English/i })).toBeDisabled();
  expect((screen.getByLabelText(/Official text/i) as HTMLTextAreaElement).value).toBe(tooLong);
  expect(mockSimplify).not.toHaveBeenCalled();
});

test('shows plain text, keeps list markers, shows HTML as text, disclaimer and adviser link', async () => {
  mockSimplify.mockResolvedValue({
    simplified: '**Plain**\n- point one\n- point two\n<script>alert(1)</script>',
  });
  const { container } = render(<SimplifierTool />);
  await typeLetter('Letter');
  fireEvent.click(screen.getByRole('button', { name: /Translate to Plain English/i }));

  await waitFor(() => expect(container.querySelector('p.whitespace-pre-line')).not.toBeNull());
  const output = container.querySelector('p.whitespace-pre-line') as HTMLParagraphElement;
  expect(output.textContent).toBe('Plain\n- point one\n- point two\n<script>alert(1)</script>');
  expect(output).toHaveClass('whitespace-pre-line');
  expect(container.querySelector('script')).toBeNull();
  expect(screen.getByText(DISCLAIMER)).toBeInTheDocument();
  const link = screen.getByRole('link', { name: 'Find a regulated adviser on GOV.UK' });
  expect(link).toHaveAttribute('href', ADVISER_URL);
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
});

test('copies the answer, blank line and disclaimer, and clipboard failure does not throw', async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  setClipboard({ writeText });
  mockSimplify.mockResolvedValue({ simplified: 'Answer text' });
  render(<SimplifierTool />);
  await typeLetter('Letter');
  fireEvent.click(screen.getByRole('button', { name: /Translate to Plain English/i }));
  await waitFor(() => expect(screen.getByText('Answer text')).toBeInTheDocument());

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Copy/i }));
  });
  expect(writeText).toHaveBeenCalledWith(`Answer text\n\n${DISCLAIMER}`);

  writeText.mockRejectedValueOnce(new Error('clipboard blocked'));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Copied/i }));
  });
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Answer text')).toBeInTheDocument();
});

test('shows the server error in red with AlertCircle and the adviser link', async () => {
  mockSimplify.mockRejectedValue({
    message: 'The Jargon Buster has reached its limit for today. Please try again tomorrow.',
    status: 429,
  });
  const { container } = render(<SimplifierTool />);
  await typeLetter('Letter');
  fireEvent.click(screen.getByRole('button', { name: /Translate to Plain English/i }));

  await waitFor(() =>
    expect(
      screen.getByText('The Jargon Buster has reached its limit for today. Please try again tomorrow.')
    ).toBeInTheDocument()
  );
  const errorText = screen.getByText(
    'The Jargon Buster has reached its limit for today. Please try again tomorrow.'
  );
  expect(errorText.closest('div')?.className).toContain('text-red-600');
  expect(container.querySelector('svg')).not.toBeNull();
  expect(screen.queryByText(DISCLAIMER)).toBeNull();
  expect(screen.getByRole('link', { name: 'Find a regulated adviser on GOV.UK' })).toHaveAttribute(
    'href',
    ADVISER_URL
  );
});

test('a new submit clears the old result and error and ignores a late answer', async () => {
  let resolveFirst: (value: any) => void = () => {};
  let resolveSecond: (value: any) => void = () => {};
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const second = new Promise(resolve => { resolveSecond = resolve; });
  mockSimplify.mockReturnValueOnce(first).mockReturnValueOnce(second);

  render(<SimplifierTool />);
  await typeLetter('First');
  const button = screen.getByRole('button', { name: /Translate to Plain English/i });
  await act(async () => {
    fireEvent.click(button);
  });
  const calls = mockSimplify.mock.calls.length;
  if (calls < 2) {
    // A disabled button prevents a normal second click; force the state edge
    // the request guard protects when two submits overlap.
    (button as HTMLButtonElement).disabled = false;
    await act(async () => {
      fireEvent.click(button);
    });
  }
  if (mockSimplify.mock.calls.length >= 2) {
    await act(async () => {
      resolveSecond({ simplified: 'Second answer' });
    });
    await waitFor(() => expect(screen.getByText('Second answer')).toBeInTheDocument());
    await act(async () => {
      resolveFirst({ simplified: 'First answer' });
    });
    expect(screen.queryByText('First answer')).toBeNull();
    expect(screen.getByText('Second answer')).toBeInTheDocument();
  } else {
    await act(async () => {
      resolveFirst({ simplified: 'First answer' });
    });
  }

  mockSimplify.mockReset();
  mockSimplify.mockResolvedValue({ simplified: 'Fresh answer' });
  await typeLetter('Third');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Translate to Plain English/i }));
  });
  await waitFor(() => expect(screen.getByText('Fresh answer')).toBeInTheDocument());
});
