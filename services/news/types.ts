import type { NewsItem } from '../../types.js';

export type Category = NewsItem['category'];

// What kind of official page a text came from. Code uses it for the status and for which source wins.
export type DocKind = 'rules' | 'act' | 'bill' | 'budget' | 'consultation' | 'statement' | 'news' | 'guidance';

// One official page as listed by GOV.UK.
export interface OfficialDoc {
  url: string;
  title: string;
  description: string;
  kind: DocKind;
  published: string; // YYYY-MM-DD, the first publication date
  updatedAt: string; // ISO, changes when GOV.UK changes the page
}

// One separate change inside an official page. A news story is one unit; a Statement of Changes is many.
export interface ChangeUnit {
  key: string; // `${doc url}#${slug of the heading}`, stable between runs
  docUrl: string;
  url: string; // the exact page the text is on
  docTitle: string;
  kind: DocKind;
  published: string; // YYYY-MM-DD
  updatedAt: string;
  heading: string; // official words
  description: string; // official one line description, '' when there is none
  text: string; // plain text given to the model
  startText: string; // official passage(s) on when the changes start, '' when there are none
  ruleDates: string[]; // rules documents only: every start date in the implementation section, YYYY-MM-DD, sorted
  oldRules?: Record<string, 'application' | 'certificate'>; // start date to who is decided under the old rules
  minor?: boolean; // the grouped "other minor changes" of one rules document
}

export interface Point {
  text: string;
  quote: string;
}

export interface CardDate {
  date: string; // YYYY-MM-DD, YYYY-MM or YYYY
  event: string;
  kind: 'starts' | 'ends' | 'other';
  quote: string;
  unitKey?: string; // source unit this date belongs to
}

export interface CardSource {
  unitKey: string;
  url: string;
  title: string;
  kind: DocKind;
  published: string;
  ruleDates: string[];
  oldRules?: Record<string, 'application' | 'certificate'>;
}

// One card per real change. Status is never stored: it is worked out on every read.
export interface StoredCard {
  id: string;
  title: string;
  category: Category;
  whatChanges: Point[];
  whoIsAffected: Point[];
  dates: CardDate[];
  sources: CardSource[]; // oldest first
  officialText: string; // shown when there are no checked points
  officialOnly?: boolean; // the page only lists these changes, so no model writes about them
  keepTitle?: boolean; // the title was chosen for the whole subject and stays
  needsWriting?: boolean; // true while a newer official page is not in the text yet
  writer: string | null; // model id, null when only official text is shown
  createdAt: string;
  updatedAt: string;
}

export interface CardStore {
  cards: StoredCard[];
  checkedAt: string; // ISO, last time GOV.UK was read without an error
}

// Work state, kept apart from the cards so page views stay small.
export interface UnitState {
  updatedAt: string;
  state: 'done' | 'official-only' | 'held';
  cardId: string | null;
  attempts: number;
  textHash: string; // to notice when GOV.UK changes the words
  lastTried?: string; // UTC YYYY-MM-DD, last retry of a held unit
}

// The official wording can be read again from GOV.UK, so only the results are kept.
export interface NewsState {
  units: Record<string, UnitState>; // by unit key
  docs: Record<string, string>; // doc url to the updatedAt that was fully worked through
}
