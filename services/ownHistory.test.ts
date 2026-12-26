import { ownRecords, LedgerRecord } from './ownHistory';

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

  it('follows a same-day change of town or name back to the first record', () => {
    const ledger = [
      rec('2022-02-08', 'none', 'Acme Ltd', 'Leeds'),
      rec('2024-01-01', 'removed', 'Acme Ltd', 'Leeds'),
      rec('2024-01-01', 'added', 'Acme', 'York'),
    ];
    const acme = { name: 'Acme', town: 'York' };
    expect(ownRecords(ledger, acme, [acme])).toEqual(ledger);
  });

  it('follows nothing when two bodies could be the earlier one, or when it still has a licence', () => {
    const two = [
      rec('2022-02-08', 'none', 'Acme', 'Leeds'),
      rec('2022-02-08', 'none', 'Acme', 'Hull'),
      rec('2024-01-01', 'removed', 'Acme', 'Leeds'),
      rec('2024-01-01', 'removed', 'Acme', 'Hull'),
      rec('2024-01-01', 'added', 'Acme', 'York'),
    ];
    const york = { name: 'Acme', town: 'York' };
    expect(days(ownRecords(two, york, [york]))).toEqual(['2024-01-01 added']);

    const flips = [
      rec('2022-02-08', 'none', 'Acme', 'Leeds'),
      rec('2026-03-09', 'updated', 'Acme', 'York'),
    ];
    const leeds = { name: 'Acme', town: 'Leeds' };
    expect(days(ownRecords(flips, york, [york, leeds]))).toEqual(['2026-03-09 updated']);
    expect(ownRecords(flips, york, [york])).toEqual(flips);
  });
});
