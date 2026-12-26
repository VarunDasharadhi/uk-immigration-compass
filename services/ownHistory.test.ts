import { earlierSelves, mayBeOlder, ownRecords, LedgerRecord } from './ownHistory';

const rec = (date: string, type: LedgerRecord['type'], company: string, city: string): LedgerRecord => ({
  date: `${date}T12:00:00.000Z`,
  type,
  data: { company, city },
});
const days = (records: LedgerRecord[]) => records.map(r => `${r.date.slice(0, 10)} ${r.type}`);

const N = 'Riverside Medical Practice';

describe('ownRecords', () => {
  it('keeps two namesakes in different towns apart', () => {
    const ledger = [
      rec('2022-02-08', 'none', N, 'Inverness'),
      rec('2025-11-05', 'added', 'Riverside medical practice', 'Blackwood'),
      rec('2026-03-12', 'updated', N, 'INVERNESS'),
    ];
    const current = [{ name: N, town: 'Inverness' }, { name: N, town: 'Blackwood' }];
    expect(days(ownRecords(ledger, current[0], current))).toEqual(['2022-02-08 none', '2026-03-12 updated']);
    expect(days(ownRecords(ledger, current[1], current))).toEqual(['2025-11-05 added']);
  });

  it('gives nothing when no record is in the town, rather than a namesake date', () => {
    const ledger = [rec('2022-02-08', 'none', N, 'Inverness')];
    const current = [{ name: N, town: 'Inverness' }, { name: N, town: 'Horsham' }];
    expect(ownRecords(ledger, current[1], current)).toEqual([]);
  });

  it('leaves the removal of one namesake off the one still licensed', () => {
    const ledger = [
      rec('2022-02-08', 'none', N, 'Leeds'),
      rec('2023-01-01', 'added', N, 'York'),
      rec('2024-01-01', 'removed', N, 'Leeds'),
    ];
    const york = { name: N, town: 'York' };
    expect(days(ownRecords(ledger, york, [york]))).toEqual(['2023-01-01 added']);
  });

  it('returns every record of a name used once in one town', () => {
    const ledger = [
      rec('2022-02-08', 'none', N, 'Leeds'),
      rec('2023-01-01', 'removed', N, 'Leeds'),
      rec('2024-01-01', 'added', N, 'LEEDS '),
    ];
    const leeds = { name: N, town: 'Leeds' };
    expect(ownRecords(ledger, leeds, [leeds])).toEqual(ledger);
  });

  it('does not split a Ltd company that moved town', () => {
    const ledger = [
      rec('2022-02-08', 'none', 'Acme Ltd', 'Leeds'),
      rec('2024-01-01', 'updated', 'Acme Limited', 'York'),
    ];
    const acme = { name: 'Acme Ltd', town: 'York' };
    expect(ownRecords(ledger, acme, [acme])).toEqual(ledger);
  });

  it('never lends the dates of a body that left the day another arrived', () => {
    const ledger = [
      rec('2022-02-08', 'added', 'Acme', 'Leeds'),
      rec('2024-03-01', 'removed', 'Acme', 'Leeds'),
      rec('2024-03-01', 'added', 'Acme', 'London'),
    ];
    const london = { name: 'Acme', town: 'London' };
    const own = ownRecords(ledger, london, [london]);
    expect(days(own)).toEqual(['2024-03-01 added']);
    // It may be a move, so London's own date is only "since at least" ...
    expect(mayBeOlder(ledger, own, [london])).toBe(true);
    // ... and Leeds is not called a removed sponsor.
    expect([...earlierSelves(ledger, [london])]).toEqual(['town:leeds|']);
  });

  it('sees no move when two bodies could be the earlier one, and lends no dates', () => {
    const two = [
      rec('2022-02-08', 'none', 'Acme', 'Leeds'),
      rec('2022-02-08', 'none', 'Acme', 'Hull'),
      rec('2024-01-01', 'removed', 'Acme', 'Leeds'),
      rec('2024-01-01', 'removed', 'Acme', 'Hull'),
      rec('2024-01-01', 'added', 'Acme', 'York'),
    ];
    const york = { name: 'Acme', town: 'York' };
    expect(days(ownRecords(two, york, [york]))).toEqual(['2024-01-01 added']);
    expect(earlierSelves(two, [york]).size).toBe(0);

    const flips = [
      rec('2022-02-08', 'none', 'Acme', 'Leeds'),
      rec('2026-03-09', 'updated', 'Acme', 'York'),
    ];
    const leeds = { name: 'Acme', town: 'Leeds' };
    expect(days(ownRecords(flips, york, [york, leeds]))).toEqual(['2026-03-09 updated']);
    // Leeds may have left the register before the ledger noticed: still no guess.
    expect(days(ownRecords(flips, york, [york]))).toEqual(['2026-03-09 updated']);

    const hull = { name: 'Acme', town: 'Hull' };
    const pair = [
      rec('2022-02-08', 'none', 'Acme', 'Leeds'),
      rec('2024-01-01', 'removed', 'Acme', 'Leeds'),
      rec('2024-01-01', 'added', 'Acme', 'York'),
      rec('2024-01-01', 'added', 'Acme', 'Hull'),
    ];
    expect(earlierSelves(pair, [york, hull]).size).toBe(0);
    for (const body of [york, hull]) {
      expect(days(ownRecords(pair, body, [york, hull]))).toEqual(['2024-01-01 added']);
    }
  });

  it('sees no move when two bodies left that day, even if one came back later', () => {
    const ledger = [
      rec('2022-02-08', 'none', 'Acme', 'Leeds'),
      rec('2022-02-08', 'none', 'Acme', 'Hull'),
      rec('2024-01-01', 'removed', 'Acme', 'Leeds'),
      rec('2024-01-01', 'removed', 'Acme', 'Hull'),
      rec('2024-01-01', 'added', 'Acme', 'York'),
      rec('2025-01-01', 'added', 'Acme', 'Hull'),
    ];
    const york = { name: 'Acme', town: 'York' };
    expect(days(ownRecords(ledger, york, [york]))).toEqual(['2024-01-01 added']);
    expect(earlierSelves(ledger, [york]).size).toBe(0);
  });

  it('sees no move from a town that still has a licence, or from no town', () => {
    for (const from of ['Leeds', '']) {
      const ledger = [
        rec('2022-02-08', 'none', 'Acme', from),
        rec('2024-01-01', 'removed', 'Acme', from),
        rec('2024-01-01', 'added', 'Acme', 'York'),
      ];
      const york = { name: 'Acme', town: 'York' };
      expect(days(ownRecords(ledger, york, [york, { name: 'Acme', town: from }]))).toEqual(['2024-01-01 added']);
      expect(earlierSelves(ledger, [york, { name: 'Acme', town: from }]).size).toBe(0);
    }
  });

  it.each(['LLP', 'plc'])('keeps the whole history of a %s that moved town', form => {
    const ledger = [
      rec('2022-02-08', 'none', `Acme ${form}`, 'Leeds'),
      rec('2024-01-01', 'updated', `Acme ${form}`, 'York'),
    ];
    const acme = { name: `Acme ${form}`, town: 'York' };
    expect(ownRecords(ledger, acme, [acme])).toEqual(ledger);
  });

  it('knows when the first date kept may not be the first', () => {
    const ledger = [rec('2022-02-08', 'none', 'Acme', 'Leeds'), rec('2023-05-02', 'added', 'Acme', 'York')];
    const york = { name: 'Acme', town: 'York' };
    const own = ownRecords(ledger, york, [york]);
    expect(mayBeOlder(ledger, own, [york])).toBe(true);
    // Leeds is on today's register, so its record is explained.
    expect(mayBeOlder(ledger, own, [york, { name: 'Acme', town: 'Leeds' }])).toBe(false);
    expect(mayBeOlder(own, own, [york])).toBe(false);
  });

  it('ties a record without a town to nobody, unless the name is one body only', () => {
    const blank = [rec('2022-02-08', 'none', 'Acme', ''), rec('2024-01-01', 'added', 'Acme', 'York')];
    const nowhere = { name: 'Acme', town: '' };
    const york = { name: 'Acme', town: 'York' };
    expect(ownRecords(blank, nowhere, [nowhere, york])).toEqual([]);
    expect(days(ownRecords(blank, york, [nowhere, york]))).toEqual(['2024-01-01 added']);
    expect(ownRecords(blank.slice(0, 1), nowhere, [nowhere])).toHaveLength(1);
  });

  it('keeps two shops of one person in one town apart', () => {
    const ledger = [
      rec('2023-05-10', 'added', 'A Person T/A Cheeky Chicken', 'Portsmouth'),
      rec('2024-01-25', 'added', 'A Person T/A Premier Store', 'Portsmouth'),
    ];
    const store = { name: 'A Person T/A Premier Store', town: 'Portsmouth' };
    expect(days(ownRecords(ledger, store, [store]))).toEqual(['2024-01-25 added']);
  });
});
