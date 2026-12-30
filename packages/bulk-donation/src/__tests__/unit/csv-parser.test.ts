import { describe, it, expect } from 'vitest';
import { parseBenevityCsv, CsvValidationError } from '../../lib/csv-parser';

function makeRow(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    'Nonprofit Name': 'Test Nonprofit',
    'Nonprofit ID': 'NP-001',
    'Disbursement ID': 'DISB-001',
    'Disbursement Date': '2025-01-15',
    'Bank Date': '2025-01-20',
    'Bank Reference ID': 'REF-001',
    'Payment Method': 'EFT',
    'Disbursement From (Grantor)': 'Benevity',
    'Company Name': 'Acme Corp',
    'Corporate / Peer Campaign': 'Campaign A',
    'Project Name': '',
    'Project ID': '',
    'Transaction ID': 'TXN-001',
    'Donation Date': '2025-01-10',
    'Donation Amount': '100.00',
    'Match Amount': '50.00',
    'Donation Currency': 'USD',
    'Foreign Exchange Rate': '',
    'Cause Support Fee': '2.50',
    'Merchant Fee': '1.00',
    'Check Fee': '0.00',
    'Donation Frequency': 'one-time',
    'Donation Method': 'check',
    'Donation Type': 'standard',
    'Donor First Name': 'Jane',
    'Donor Last Name': 'Doe',
    'Donor Comment': 'For operations',
    ...overrides,
  };
}

function toCsv(rows: Record<string, string>[]): Buffer {
  const headers = Object.keys(rows[0]);
  const lines = [
    headers.join(','),
    ...rows.map((r) => headers.map((h) => r[h] ?? '').join(',')),
  ];
  return Buffer.from(lines.join('\n'));
}

describe('parseBenevityCsv', () => {
  it('parses a well-formed row', () => {
    const result = parseBenevityCsv(toCsv([makeRow()]));
    expect(result).toHaveLength(1);
    expect(result[0].transactionId).toBe('TXN-001');
    expect(result[0].nonprofitName).toBe('Test Nonprofit');
    expect(result[0].companyName).toBe('Acme Corp');
  });

  it('parses a flat export, which has no Net Total Payment footer, with zero and positive fees', () => {
    const result = parseBenevityCsv(toCsv([makeRow(), makeRow({ 'Transaction ID': 'TXN-002', 'Cause Support Fee': '0.00', 'Merchant Fee': '0.00' })]));
    expect(result.map((r) => r.merchantFeeCents)).toEqual([100, 0]);
  });

  it('refuses a flat export with a negative fee, naming the line and the fee column', () => {
    const csv = toCsv([makeRow(), makeRow({ 'Transaction ID': 'TXN-002', 'Merchant Fee': '-1.00' })]);
    expect(() => parseBenevityCsv(csv)).toThrow(
      'Could not import the CSV (1 problem):\nline 3 (TXN-002), "Merchant Fee": the fee is negative ("-1.00") and the file has no "Net Total Payment" line to check it against',
    );
  });

  it('lists every negative fee in a flat export', () => {
    const csv = toCsv([makeRow({ 'Cause Support Fee': '-2.50', 'Check Fee': '-0.01' })]);
    expect(() => parseBenevityCsv(csv)).toThrow(/2 problems.*\n.*"Cause Support Fee".*\n.*"Check Fee"/);
  });

  it('parses numeric money fields as integer cents', () => {
    const result = parseBenevityCsv(toCsv([makeRow()]));
    expect(result[0].donationAmountCents).toBe(10000);
    expect(result[0].matchAmountCents).toBe(5000);
    expect(result[0].causeSupportFeeCents).toBe(250);
    expect(result[0].merchantFeeCents).toBe(100);
    expect(result[0].checkFeeCents).toBe(0);
  });

  it('treats empty numeric fields as 0 cents', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Donation Amount': '', 'Match Amount': '  ' })]));
    expect(result[0].donationAmountCents).toBe(0);
    expect(result[0].matchAmountCents).toBe(0);
  });

  it('throws CsvValidationError on non-numeric money values rather than silently zeroing', () => {
    expect(() => parseBenevityCsv(toCsv([makeRow({ 'Donation Amount': 'N/A', 'Check Fee': 'bad' })])))
      .toThrow(CsvValidationError);
  });

  it('reports the offending transaction and field in the validation error', () => {
    try {
      parseBenevityCsv(toCsv([makeRow({ 'Transaction ID': 'TXN-BAD', 'Donation Amount': 'oops' })]));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(CsvValidationError);
      const issues = (err as CsvValidationError).issues.join(' ');
      expect(issues).toContain('line 2 (TXN-BAD), "Donation Amount": not a number: "oops"');
    }
  });

  it('parses foreignExchangeRate as null when empty', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Foreign Exchange Rate': '' })]));
    expect(result[0].foreignExchangeRate).toBeNull();
  });

  it('parses foreignExchangeRate as number when present', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Foreign Exchange Rate': '1.23' })]));
    expect(result[0].foreignExchangeRate).toBe(1.23);
  });

  it('defaults currency to USD when column is absent', () => {
    const row = makeRow();
    delete (row as Record<string, string>)['Donation Currency'];
    const result = parseBenevityCsv(toCsv([row]));
    expect(result[0].currency).toBe('USD');
  });

  it('refuses a flat-export row in a foreign currency', () => {
    expect(() => parseBenevityCsv(toCsv([makeRow(), makeRow({ 'Transaction ID': 'TXN-002', 'Donation Currency': 'eur' })])))
      .toThrow('Could not import the CSV (1 problem):\nline 3 (TXN-002), "Donation Currency": "EUR" is not USD; only USD gifts can be imported');
  });

  it('filters out rows with empty transactionId', () => {
    const valid = makeRow({ 'Transaction ID': 'TXN-VALID' });
    const empty = makeRow({ 'Transaction ID': '' });
    const result = parseBenevityCsv(toCsv([valid, empty]));
    expect(result).toHaveLength(1);
    expect(result[0].transactionId).toBe('TXN-VALID');
  });

  it('returns empty array for CSV with only headers', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Transaction ID': '' })]));
    expect(result).toHaveLength(0);
  });

  it('parses multiple rows', () => {
    const rows = [
      makeRow({ 'Transaction ID': 'TXN-1' }),
      makeRow({ 'Transaction ID': 'TXN-2' }),
      makeRow({ 'Transaction ID': 'TXN-3' }),
    ];
    const result = parseBenevityCsv(toCsv(rows));
    expect(result).toHaveLength(3);
    expect(result.map((r) => r.transactionId)).toEqual(['TXN-1', 'TXN-2', 'TXN-3']);
  });

  it('maps Disbursement From (Grantor) to disbursementFrom', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Disbursement From (Grantor)': 'Fidelity' })]));
    expect(result[0].disbursementFrom).toBe('Fidelity');
  });

  it('maps Corporate / Peer Campaign to corporatePeerCampaign', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Corporate / Peer Campaign': 'Spring Drive' })]));
    expect(result[0].corporatePeerCampaign).toBe('Spring Drive');
  });

  it('trims whitespace from string fields', () => {
    const result = parseBenevityCsv(toCsv([makeRow({ 'Company Name': '  Acme  ' })]));
    expect(result[0].companyName).toBe('Acme');
  });

  it('strips UTF-8 BOM prefix that Excel adds to CSV exports', () => {
    // Excel writes a BOM (﻿) before the first header, which would otherwise
    // corrupt the column name and cause silent mapping failures.
    const rows = [makeRow()];
    const headers = Object.keys(rows[0]);
    const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => r[h] ?? '').join(','))];
    const csvWithBom = Buffer.from('﻿' + lines.join('\n'), 'utf8');
    const result = parseBenevityCsv(csvWithBom);
    expect(result).toHaveLength(1);
    expect(result[0].transactionId).toBe('TXN-001');
  });

  it('fails the file when no header has a Transaction ID column', () => {
    const rows = [makeRow()];
    const headers = Object.keys(rows[0]).filter((h) => h !== 'Transaction ID');
    const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => r[h] ?? '').join(','))];
    expect(() => parseBenevityCsv(Buffer.from(lines.join('\n')))).toThrow('no header row with a "Transaction ID" column');
  });

  it.each(['Donation Amount', 'Match Amount', 'Cause Support Fee', 'Merchant Fee', 'Check Fee'])(
    'refuses the whole file when the %s column is missing, naming it and the headers found',
    (missing) => {
      const rows = [makeRow({ 'Transaction ID': 'TXN-1' }), makeRow({ 'Transaction ID': 'TXN-2' })];
      const headers = Object.keys(rows[0]).filter((h) => h !== missing);
      const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => r[h]).join(','))];
      expect(() => parseBenevityCsv(Buffer.from(lines.join('\n')))).toThrow(
        `Could not import the CSV (1 problem):\nno "${missing}" column; the header has: ${headers.join(', ')}`,
      );
    },
  );

  it('names every missing amount column in one problem', () => {
    const csv = 'Transaction ID,Disbursement Date,Donation Amt\nT1,2025-09-01,5.00';
    expect(() => parseBenevityCsv(Buffer.from(csv))).toThrow(
      'no "Donation Amount", "Match Amount", "Cause Support Fee", "Merchant Fee" or "Check Fee" column; the header has: Transaction ID, Disbursement Date, Donation Amt',
    );
  });

  it('refuses a flat export whose Check Fee column is renamed', () => {
    const csv = toCsv([makeRow()]).toString().replace('Check Fee', 'Check Fees');
    expect(() => parseBenevityCsv(Buffer.from(csv))).toThrow('no "Check Fee" column; the header has:');
  });

  it('collects validation issues from multiple bad rows before throwing', () => {
    const bad1 = makeRow({ 'Transaction ID': 'TXN-BAD1', 'Donation Amount': 'X' });
    const bad2 = makeRow({ 'Transaction ID': 'TXN-BAD2', 'Match Amount': 'Y' });
    try {
      parseBenevityCsv(toCsv([bad1, bad2]));
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(CsvValidationError);
      const issues = (err as CsvValidationError).issues.join(' ');
      expect(issues).toContain('TXN-BAD1');
      expect(issues).toContain('TXN-BAD2');
    }
  });

  it('handles non-ASCII donor names without error', () => {
    const result = parseBenevityCsv(toCsv([makeRow({
      'Donor First Name': 'Ångström',
      'Donor Last Name': '山田',
    })]));
    expect(result[0].donorFirstName).toBe('Ångström');
    expect(result[0].donorLastName).toBe('山田');
  });
});

describe('date normalisation', () => {
  const AMOUNTS = 'Donation Amount,Match Amount,Cause Support Fee,Merchant Fee,Check Fee';
  const HEADER = `Transaction ID,Disbursement Date,Bank Date,Donation Date,${AMOUNTS}`;
  const parse = (row: string) => parseBenevityCsv(Buffer.from(`${HEADER}\n${row},5.00,0.00,0.00,0.00,0.00`));

  it('keeps ISO dates, drops a time part, and leaves blanks empty', () => {
    const [row] = parse('T1,2025-09-01,2025-09-03T14:05:00Z,');
    expect(row.disbursementDate).toBe('2025-09-01');
    expect(row.bankDate).toBe('2025-09-03');
    expect(row.donationDate).toBe('');
  });

  it('fails the whole file on a gift with no disbursement date, naming the line and the column', () => {
    expect(() => parse('T1,,,')).toThrow(/line 2 \(T1\), "Disbursement Date": no disbursement date/);
    expect(() => parseBenevityCsv(Buffer.from(`Transaction ID,Donation Date,${AMOUNTS}\nT1,2025-09-01,5.00,0.00,0.00,0.00,0.00`))).toThrow(/"Disbursement Date": no disbursement date/);
  });

  it('fails the file on a non-ISO or impossible date', () => {
    expect(() => parse('T1,9/1/2025,,')).toThrow(CsvValidationError);
    expect(() => parse('T1,2025-02-30,,')).toThrow(CsvValidationError);
  });
});


/**
 * Benevity's Donations Report: a key/value preamble, the gift table, a totals
 * footer; CRLF line endings, no BOM, quoted amounts with thousands separators
 * and a trailing empty Fee Comment cell. Names and ids here are synthetic.
 */
describe('Donations Report layout', () => {
  const HEADER = [
    'Company', 'Project', 'Donation Date', 'Donor First Name', 'Donor Last Name', 'Email', 'Address', 'City',
    'State/Province', 'Postal Code', 'Activity', 'Comment', 'Transaction ID', 'Donation Frequency', 'Currency',
    'Project Remote ID', 'Source', 'Reason', 'Total Donation to be Acknowledged', 'Match Amount',
    'Cause Support Fee', 'Merchant Fee', 'Fee Comment',
  ].join(',');
  const gift = (txn: string, date: string, comment: string, gross: string, match: string) =>
    `Example Co,Example Nonprofit,${date},Pat,Example,Not shared by donor,Not shared by donor,Not shared by donor,` +
    `Not shared by donor,00000,,${comment},${txn},One Time,USD,,Donation,User Donation,${gross},${match},0.00,0.00,`;
  const TOTALS = 'Totals,,,,,,,,,,,,,,,,,,"1,700.00","3,200.00",0.00,0.00';
  const report = (opts: { checkFee?: string; match?: string; checkFeeLabel?: string; extraGift?: string; totals?: string | null; net?: string | null } = {}) => Buffer.from([
    'Donations Report,',
    '"#-------------------------------------------",',
    'Charity Name,Example Nonprofit',
    'Charity ID,000-000000000',
    'Period Ending,Thu 16 Apr 2026 0:00:00',
    'Currency,USD',
    'Payment Method,EFT',
    'Disbursement ID,DISB0000AA',
    'Note,Synthetic report for tests.',
    '"#-------------------------------------------",',
    '',
    HEADER,
    gift('TXNAAAA001', '2026-02-06T15:03:38Z', 'For the robotics team', '"1,500.00"', `"${opts.match ?? '3,000.00'}"`),
    gift('TXNAAAA002', '2026-03-29T17:03:08Z', '', '200.00', '200.00'),
    ...(opts.extraGift === undefined ? [] : [opts.extraGift]),
    ...(opts.totals === null ? [] : [opts.totals ?? TOTALS]),
    'Total Donations (Gross),"4,900.00"',
    `${opts.checkFeeLabel ?? 'Check Fee'},${opts.checkFee ?? '0.00'}`,
    ...(opts.net === null ? [] : [`Net Total Payment,${opts.net ?? '"4,900.00"'}`]),
    '',
  ].join('\r\n'));

  it('accepts the report without a Check Fee column, as its fee is a footer row', () => {
    expect(HEADER).not.toContain('Check Fee');
    expect(parseBenevityCsv(report())).toHaveLength(2);
  });

  it('reads gifts from the table and the disbursement fields from the preamble', () => {
    const rows = parseBenevityCsv(report());
    expect(rows.map((r) => r.transactionId)).toEqual(['TXNAAAA001', 'TXNAAAA002']);
    expect(rows[0]).toMatchObject({
      nonprofitName: 'Example Nonprofit',
      nonprofitId: '000-000000000',
      disbursementId: 'DISB0000AA',
      disbursementDate: '2026-04-16',
      paymentMethod: 'EFT',
      currency: 'USD',
      companyName: 'Example Co',
      projectName: 'Example Nonprofit',
      donationDate: '2026-02-06',
      donationAmountCents: 150000,
      matchAmountCents: 300000,
      checkFeeCents: 0,
      donorFirstName: 'Pat',
      donorComment: 'For the robotics team',
    });
    expect(rows[1]).toMatchObject({ donationAmountCents: 20000, matchAmountCents: 20000, donorComment: '' });
  });

  it('names the line, the gift and the column of a bad value', () => {
    expect(() => parseBenevityCsv(report({ match: '3,0x0.00' })))
      .toThrow('line 13 (TXNAAAA001), "Match Amount": not a number: "3,0x0.00"');
  });

  it('fails the file on a non-zero footer check fee rather than dropping it', () => {
    expect(() => parseBenevityCsv(report({ checkFee: '5.00' })))
      .toThrow('line 17, "Check Fee": "5.00" is a disbursement-level fee this import cannot assign to a gift');
    expect(() => parseBenevityCsv(report({ checkFee: '5.00', checkFeeLabel: '" CHECK FEE "' })))
      .toThrow('line 17, "CHECK FEE": "5.00" is a disbursement-level fee');
  });

  it('fails a gift row with fewer cells than the header', () => {
    const short = gift('TXNAAAA003', '2026-03-30T10:00:00Z', '', '50.00', '0.00').replace(/,0\.00,0\.00,$/, '');
    expect(() => parseBenevityCsv(report({ extraGift: short })))
      .toThrow('line 15: 20 cells, but the header has 23');
  });

  it('fails a gift row whose unquoted comma adds a cell', () => {
    const long = gift('TXNAAAA003', '2026-03-30T10:00:00Z', 'In memory of Sam, with love', '50.00', '0.00');
    expect(() => parseBenevityCsv(report({ extraGift: long })))
      .toThrow('line 15: 24 cells, but the header has 23');
  });

  it('fails a short row that lost its Transaction ID rather than skipping it', () => {
    expect(() => parseBenevityCsv(report({ extraGift: 'Example Co,Example Nonprofit' })))
      .toThrow('line 15: 2 cells, but the header has 23');
  });

  it('passes when the Totals row matches the parsed gifts', () => {
    expect(parseBenevityCsv(report()).map((r) => r.transactionId)).toEqual(['TXNAAAA001', 'TXNAAAA002']);
  });

  it('refuses the file when a Totals column is a cent off the parsed gifts', () => {
    const offByOne = 'Totals,,,,,,,,,,,,,,,,,,"1,700.01","3,200.00",0.00,0.00';
    expect(() => parseBenevityCsv(report({ totals: offByOne })))
      .toThrow('Could not import the CSV (1 problem):\nline 15, Totals, "Total Donation to be Acknowledged": report says $1,700.01, gifts add up to $1,700.00');
  });

  it('refuses a Totals cell that is not a number', () => {
    expect(() => parseBenevityCsv(report({ totals: 'Totals,,,,,,,,,,,,,,,,,,n/a,"3,200.00",0.00,0.00' })))
      .toThrow('line 15, Totals, "Total Donation to be Acknowledged": not a number: "n/a"');
  });

  it('refuses a gift whose Currency is not USD, naming the line and the code', () => {
    const csv = report().toString().replace(/,USD,/g, ',CAD,').replace('Currency,USD', 'Currency,CAD');
    expect(() => parseBenevityCsv(Buffer.from(csv)))
      .toThrow('"Currency": "CAD" is not USD; only USD gifts can be imported');
  });

  it('reads the gifts unchecked when there is no Totals row', () => {
    expect(parseBenevityCsv(report({ totals: null })).map((r) => r.transactionId)).toEqual(['TXNAAAA001', 'TXNAAAA002']);
  });

  const feeGift = (cause: string, merchant: string) =>
    gift('TXNAAAA003', '2026-03-30T10:00:00Z', '', '0.00', '0.00').replace(/,0\.00,0\.00,$/, `,${cause},${merchant},`);
  const feeTotals = (cause: string, merchant: string) => `Totals,,,,,,,,,,,,,,,,,,"1,700.00","3,200.00",${cause},${merchant}`;

  it('passes when Net Total Payment matches the gifts net of their fees', () => {
    const csv = report({ extraGift: feeGift('25.00', '5.00'), totals: feeTotals('25.00', '5.00'), net: '"4,870.00"' });
    expect(parseBenevityCsv(csv)).toHaveLength(3);
  });

  it('refuses a negative fee that raises the net above Net Total Payment, naming both figures', () => {
    const csv = report({ extraGift: feeGift('0.00', '-200.00'), totals: feeTotals('0.00', '-200.00') });
    expect(() => parseBenevityCsv(csv))
      .toThrow('Could not import the CSV (1 problem):\nline 19: "Net Total Payment" is $4,900.00 but the gifts net to $5,100.00');
  });

  it('accepts a negative fee when Net Total Payment agrees with it', () => {
    const csv = report({ extraGift: feeGift('0.00', '-200.00'), totals: feeTotals('0.00', '-200.00'), net: '"5,100.00"' });
    expect(parseBenevityCsv(csv)).toHaveLength(3);
  });

  it('refuses a negative fee in a report that has no Net Total Payment line', () => {
    const csv = report({ extraGift: feeGift('0.00', '-200.00'), totals: feeTotals('0.00', '-200.00'), net: null });
    expect(() => parseBenevityCsv(csv))
      .toThrow('line 15 (TXNAAAA003), "Merchant Fee": the fee is negative ("-200.00") and the file has no "Net Total Payment" line to check it against');
  });

  it('refuses the file when Net Total Payment disagrees with the gifts', () => {
    expect(() => parseBenevityCsv(report({ net: '"4,800.00"' })))
      .toThrow('line 18: "Net Total Payment" is $4,800.00 but the gifts net to $4,900.00');
  });

  it('refuses a Net Total Payment that is not a number', () => {
    expect(() => parseBenevityCsv(report({ net: 'n/a' })))
      .toThrow('line 18, "Net Total Payment": not a number: "n/a"');
  });

  it('lists every problem and counts them', () => {
    const bad = (n: number) => gift(`TXNBAD000${n}`, '2026-03-30T10:00:00Z', '', 'x', '0.00');
    const csv = report({ extraGift: [1, 2, 3, 4, 5, 6].map(bad).join('\r\n') });
    try {
      parseBenevityCsv(csv);
      throw new Error('expected throw');
    } catch (err) {
      const message = (err as Error).message;
      expect(message.startsWith('Could not import the CSV (6 problems):\n')).toBe(true);
      expect(message).toContain('line 20 (TXNBAD0006), "Total Donation to be Acknowledged": not a number: "x"');
    }
  });
});

describe('malformed CSV', () => {
  it('reports the line of an unclosed quote', () => {
    expect(() => parseBenevityCsv(Buffer.from('Transaction ID,Donation Amount\nT1,"5.00\n')))
      .toThrow(/Could not import the CSV \(1 problem\):\n.*line/i);
  });
});

describe('file-level problems', () => {
  it('says an empty file is empty', () => {
    expect(() => parseBenevityCsv(Buffer.from(''))).toThrow('the file is empty');
    expect(() => parseBenevityCsv(Buffer.from('\uFEFF\n\n'))).toThrow('the file is empty');
  });

  it('says an Excel workbook renamed to .csv is not a CSV', () => {
    const xlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('rest of zip')]);
    expect(() => parseBenevityCsv(xlsx)).toThrow(/Excel workbook.*CSV/);
  });

  it('names the line and column of broken quoting without echoing the cell', () => {
    let message = '';
    try {
      parseBenevityCsv(Buffer.from('Transaction ID,Donor Last Name\nT1,x"Example"\n'));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('line 2, column 2');
    expect(message).not.toContain('Example');
  });
});
