/** @jest-environment node */
import { normalizeCategory } from './newsParsing.js';

test('test_6_category_matches_whole_partner_words_and_youth_mobility_as_work', () => {
  expect(
    normalizeCategory('Youth Mobility Scheme: changes to partner country quotas for 2026')
  ).toBe('Work');
  expect(normalizeCategory('New UK-Nigeria partnership to speed up removals')).toBe('General');
  expect(normalizeCategory('unmarried partner visa')).toBe('Family');
  expect(normalizeCategory('Dependants and partners of applicants')).toBe('Family');
  expect(normalizeCategory('partner country quotas')).toBe('General');
  expect(normalizeCategory('partner countries and territories')).toBe('General');
});
