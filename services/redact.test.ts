/** @jest-environment node */
import { redactPersonal } from './redact.js';

test('removes emails and phone numbers', () => {
  const input =
    'Email jane.doe+tag@example.co.uk or call 020 7946 0958, +44 (0)7700 900123, 0044 20 7946 0958 or +1 (555) 123-4567.';
  const out = redactPersonal(input);
  expect(out).not.toMatch(/jane|example\.co\.uk|7946|7700|900123|555/);
  expect(out).toBe(
    'Email [email removed] or call [phone number removed], [phone number removed], [phone number removed] or [phone number removed].'
  );
});

test('removes Home Office references, share codes and long numbers', () => {
  const input = [
    'GWF123456789',
    'UAN 1234 5678 9012 3456',
    'A1234567',
    'A1234567/2',
    'ZU1234567',
    'AB1234567',
    'C2G8J15738H',
    'IHS123456789',
    'IHSA12345678',
    'E4G8J15738H2K9',
    'QQ 12 34 56 C',
    'HU/12345/2026',
    'PA/01234/2026',
    'UI-2026-001234',
    'share code ABC 123 DEF',
    'ref 1234 5678',
    'passport 1234 56789',
    'and 1234567',
  ].join(' ');
  const out = redactPersonal(input);
  expect(out).toBe(
    [
      '[reference removed]',
      'UAN [reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      '[reference removed]',
      'share code [reference removed]',
      'ref [reference removed]',
      'passport [reference removed]',
      'and [reference removed]',
    ].join(' ')
  );
});

test('removes share codes after is, colon, bracket or dash', () => {
  expect(redactPersonal('share code is W12 34K 5BC')).toBe('share code is [reference removed]');
  expect(redactPersonal('share code: W1234K5BC')).toBe('share code: [reference removed]');
  expect(redactPersonal('share code (W12 34K 5BC)')).toBe('share code ([reference removed])');
  expect(redactPersonal('share code - W12 34K 5BC')).toBe('share code - [reference removed]');
  expect(redactPersonal('share code ABC DEF GHI')).toBe('share code ABC DEF GHI');
});

test('does not change dates, money, rule numbers, years, day counts, times or postcodes', () => {
  const input =
    'Dates: 3 September 2026, 03/09/2026, 2026-09-03. Money: £12,006, £11,740.22, GBP 1200000. Rules: 276B, 322(5), ST 12.3, 9.7.2, 276ADE(1)(vi), SW 14.5, EX.1(b), 39E, HC 1691. Years 2026, 28 days, 12:30, SW1A 1AA.';
  expect(redactPersonal(input)).toBe(input);
});

test('finishes hostile 8000 character inputs quickly', () => {
  const inputs = [
    'A'.repeat(8000),
    '1'.repeat(8000),
    `${'a'.repeat(7999)}@`,
    `a@${'a'.repeat(7998)}`,
    'A1'.repeat(4000),
    '@'.repeat(8000),
    '1 '.repeat(4000),
    `ref ${'1 '.repeat(3997)}`,
    'share code '.repeat(700).slice(0, 8000),
  ];
  for (const input of inputs) {
    const started = performance.now();
    redactPersonal(input);
    expect(performance.now() - started).toBeLessThan(50);
  }
});

test('money and dates next to other numbers are never read as a phone number', () => {
  for (const text of ['2026-09-03 2026-10-04', 'held £10,000 03 09 2026 and 28 days', '01 02 2026 to 05 06 2026']) {
    expect(redactPersonal(text)).toBe(text);
  }
  expect(redactPersonal('Tel: (020) 7946 0958')).toBe('Tel: [phone number removed]');
  expect(redactPersonal('Tel.020 7946 0958')).toBe('Tel.[phone number removed]');
});
