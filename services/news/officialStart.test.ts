/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import type { ChangeUnit, OfficialDoc } from './types.js';
import { officialStart } from './officialStart.js';
import { splitRules } from './sources.js';

const originalEnv = { ...process.env };
const originalFetch = global.fetch;

interface Fixture {
  page: {
    base_path: string;
    title: string;
    description: string;
    public_updated_at: string;
  };
  memorandum: { url: string; body: string };
  statement: { url: string; body: string };
}

function loadFixture(name: string): Fixture {
  const file = path.resolve(process.cwd(), 'services/news/fixtures', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Fixture;
}

function fixtureUnits(name: string, published: string): ChangeUnit[] {
  const fixture = loadFixture(name);
  const doc: OfficialDoc = {
    url: `https://www.gov.uk${fixture.page.base_path}`,
    title: fixture.page.title,
    description: fixture.page.description,
    kind: 'rules',
    published,
    updatedAt: fixture.page.public_updated_at,
  };
  return splitRules(
    doc,
    fixture.memorandum.url,
    fixture.memorandum.body,
    fixture.statement.body
  );
}

function unitWithHeading(units: ChangeUnit[], pattern: RegExp): ChangeUnit {
  const unit = units.find(candidate => pattern.test(candidate.heading));
  expect(unit).toBeDefined();
  return unit as ChangeUnit;
}

function todayNewsUnit(text: string, published = '2026-12-10'): ChangeUnit {
  return {
    key: 'https://www.gov.uk/government/news/example#example',
    docUrl: 'https://www.gov.uk/government/news/example',
    url: 'https://www.gov.uk/government/news/example',
    docTitle: 'Example news story',
    kind: 'news',
    published,
    updatedAt: '2026-12-10T00:00:00.000Z',
    heading: 'Example news story',
    description: '',
    text,
    startText: '',
    ruleDates: [],
  };
}

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

test('test_1_official_start_dates_from_rules_text_and_start_text', () => {
  const hc1691 = fixtureUnits('hc1691', '2026-03-05');
  const english = unitWithHeading(hc1691, /^Change to English language requirements$/);
  expect(officialStart(english)).toMatchObject({
    date: '2027-03-26',
    event: 'Change starts',
    kind: 'starts',
    unitKey: english.key,
  });
  expect(officialStart(english)?.quote).toContain('will come into force on 26 March 2027');

  const hc1333 = fixtureUnits('hc1333', '2025-10-14');
  const graduate = unitWithHeading(hc1333, /Graduate route to 18 months/);
  expect(officialStart(graduate)).toMatchObject({ date: '2027-01-01' });

  const hc791 = fixtureUnits('hc791', '2026-12-10');
  expect(
    officialStart(unitWithHeading(hc791, /Skilled Worker: phased approach/))
  ).toMatchObject({ date: '2027-01-27' });
  expect(
    officialStart(unitWithHeading(hc791, /Eritrean Nationals on the Visit Visa Route/))
  ).toMatchObject({ date: '2026-12-10' });
  expect(
    officialStart(
      unitWithHeading(hc791, /closure of the Immigration Salary List and changes to the Temporary Shortage List/)
    )
  ).toMatchObject({ date: '2027-01-01' });
  expect(
    officialStart(unitWithHeading(hc791, /Family: change to strengthen the integrity/))
  ).toMatchObject({ date: '2027-01-04' });

  const hc584 = fixtureUnits('hc584', '2026-09-03');
  expect(
    officialStart(unitWithHeading(hc584, /support victims of modern slavery/))
  ).toMatchObject({ date: '2026-10-08' });

  expect(officialStart(unitWithHeading(hc1691, /^Introduction of the Visa Brake$/))).toBeNull();
});

test('test_2_news_from_today_only_in_first_two_paragraphs', () => {
  const secondParagraph = todayNewsUnit(
    'The first paragraph gives the background to the story.\n\nFrom today, victims of modern slavery can apply for permission to work.',
    '2026-12-10'
  );
  const fromSecond = officialStart(secondParagraph);
  expect(fromSecond).toMatchObject({
    date: '2026-12-10',
    event: 'Change starts',
    kind: 'starts',
    unitKey: secondParagraph.key,
  });
  expect(fromSecond?.quote).toBe(
    'From today, victims of modern slavery can apply for permission to work.'
  );

  const paragraphs = [
    'Paragraph one gives the background.',
    'Paragraph two sets out the policy.',
    'Paragraph three gives more detail.',
    'Paragraph four gives another detail.',
    'Paragraph five gives another detail.',
    'Paragraph six gives another detail.',
    'Paragraph seven gives another detail.',
    'Paragraph eight gives another detail.',
    'Paragraph nine gives another detail.',
    'From today, it must be earned.',
  ];
  expect(officialStart(todayNewsUnit(paragraphs.join('\n\n')))).toBeNull();
});

test('test_3_a_doubtful_date_is_left_out_not_guessed', () => {
  const december = fixtureUnits('hc791', '2026-12-10');
  // The memorandum gives Part 11A its own date, 31 December, not the "all other changes" date.
  expect(officialStart(unitWithHeading(december, /Part 11A/))).toMatchObject({ date: '2026-12-31' });
  expect(officialStart(unitWithHeading(december, /^Other minor changes/))).toBeNull();
  // Only some EU Settlement Scheme changes start on 9 December, so no single date is given.
  const september = fixtureUnits('hc584', '2026-09-03');
  expect(officialStart(unitWithHeading(september, /EUSS/))).toBeNull();
  // "appendix HPI" has its own date, so the general date of 11 November must not be used.
  const october = fixtureUnits('hc1333', '2025-10-14');
  expect(officialStart(unitWithHeading(october, /High Potential Individual/))).toBeNull();
  expect(officialStart(unitWithHeading(october, /Innovator Founder/))).toMatchObject({ date: '2025-11-25' });
});

test('test_8_news_today_bracket_uses_day_and_month_or_rejects_impossible_date', () => {
  const withDay = todayNewsUnit(
    'From today (25 February), non-visa nationals must apply for permission to enter.',
    '2026-02-24'
  );
  expect(officialStart(withDay)).toMatchObject({
    date: '2026-02-25',
    event: 'Change starts',
    kind: 'starts',
    quote: 'From today (25 February), non-visa nationals must apply for permission to enter.',
  });

  const withYear = todayNewsUnit(
    'From today (25 February 2027), non-visa nationals must apply for permission to enter.',
    '2026-02-24'
  );
  expect(officialStart(withYear)).toMatchObject({ date: '2027-02-25' });

  const plain = todayNewsUnit(
    'From today, non-visa nationals must apply for permission to enter.',
    '2026-02-24'
  );
  expect(officialStart(plain)).toMatchObject({ date: '2026-02-24' });

  const impossible = todayNewsUnit(
    'From today (31 February), non-visa nationals must apply for permission to enter.',
    '2026-02-24'
  );
  expect(officialStart(impossible)).toBeNull();
});
