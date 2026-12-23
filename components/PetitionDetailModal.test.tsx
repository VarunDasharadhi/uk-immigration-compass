import { render, screen, cleanup } from '@testing-library/react';
import { PetitionDetailModal } from './PetitionDetailModal';

afterEach(cleanup);

const show = (status: string, signatures: number) => render(
  <PetitionDetailModal
    petition={{ id: 'pet-1', title: 'T', summary: 'S', signatures, status, isActive: true, url: 'https://petition.parliament.uk/petitions/1' }}
    onClose={() => {}}
  />
);

it.each([
  ['Awaiting Response', 12000, /government has not responded yet/i],
  ['Government Responded', 12000, /government has responded\./i],
  ['Debate Scheduled', 120000, /has scheduled a debate/i],
  ['Debated in Parliament', 120000, /has debated this petition/i],
  ['Open', 120000, /will consider this petition/i],
])('says what happens next for %s', (status, signatures, text) => {
  show(status as string, signatures as number);
  expect(screen.getByText(text as RegExp)).toBeTruthy();
});
