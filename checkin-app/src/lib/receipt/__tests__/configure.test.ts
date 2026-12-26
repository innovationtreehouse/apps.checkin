import { configureReceipt, createGmailReader, type ReceiptConfig } from '@checkin/receipt';
import type { Session } from 'next-auth';
import prisma from '@/lib/prisma';
import { postToList } from '@/lib/emailOutbox';
import { expenseOutcomes } from '@checkin/expense';
import { receivingOutcomes } from '@checkin/workflow-mapping';
import { giftOutcomes } from '@checkin/bulk-donation';
import { sessionUser } from '@/lib/components/host';
import { postPurchaseOutcome } from '@/lib/purchaseOutcomeMail';
import { postMailReply } from '@/lib/receipt/mailReply';
import { receiptMailboxConfig } from '../mailboxConfig';
import { configureRuntime } from '../configure';

jest.mock('@aws-sdk/client-lambda', () => ({ LambdaClient: jest.fn(), InvokeCommand: jest.fn() }));
jest.mock('@aws-sdk/client-s3', () => ({ S3Client: jest.fn() }));
jest.mock('@checkin/receipt', () => ({
    configureReceipt: jest.fn(),
    createAnthropicOcr: jest.fn(),
    createGmailReader: jest.fn(() => ({ listRecent: jest.fn() })),
    fixtureOcr: {},
}));
jest.mock('@checkin/expense', () => ({ reimbursementStatus: {}, expenseOutcomes: { forReceipts: jest.fn() } }));
jest.mock('@checkin/workflow-mapping', () => ({ ingestReceipt: jest.fn(), receivingOutcomes: jest.fn() }));
jest.mock('@checkin/bulk-donation', () => ({ recordInKindDonor: jest.fn(), withdrawInKind: jest.fn(), giftOutcomes: jest.fn() }));
jest.mock('@/lib/components/host', () => ({ getOrg: jest.fn(), sessionUser: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ postToList: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/receipt/mailReply', () => ({ postMailReply: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@/lib/purchaseOutcomeMail', () => ({ postPurchaseOutcome: jest.fn() }));
jest.mock('@/lib/appSettings', () => ({ ...jest.requireActual('@/lib/appSettings'), resolveDisplayTimezone: jest.fn().mockResolvedValue('America/Chicago') }));

const ADULT_DOB = new Date('1980-01-01');

function person(over: Record<string, unknown> = {}) {
    return {
        id: 7,
        name: 'Pat Example',
        email: 'pat@example.org',
        dateOfBirth: ADULT_DOB,
        isDeclaredAdult: false,
        householdId: 1,
        isHouseholdLead: true,
        canAccessStaging: false,
        mailAliases: [],
        roles: [],
        toolStatuses: [],
        programsLed: [],
        programVolunteers: [],
        household: { orgMembership: { status: 'ACTIVE', isVolunteerFamily: false } },
        ...over,
    };
}

function boundConfig(): ReceiptConfig {
    configureRuntime();
    const config = jest.mocked(configureReceipt).mock.calls.at(-1)?.[0];
    if (!config) throw new Error('configureReceipt was not called');
    return config;
}

describe('receipt runtime: mail intake bindings', () => {
    const env = { ...process.env };
    afterEach(() => {
        process.env = { ...env };
        jest.clearAllMocks();
    });

    it('attributes mail to the one adult member with that sign-in email', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([person()]);
        const found = await boundConfig().people?.submitterByEmail('pat@example.org');
        expect(found).toEqual({ id: 7, name: 'Pat Example', firstName: 'Pat', lastName: 'Example', isAdult: true, raisedMailLimit: false });
        expect(jest.mocked(prisma.person.findMany).mock.calls[0][0]).toMatchObject({
            where: {
                accounts: { some: {} },
                OR: [{ email: { equals: 'pat@example.org', mode: 'insensitive' } }, { mailAliases: { some: { address: 'pat@example.org', approvedAt: { not: null } } } }],
            },
        });
    });

    it('resolves a Treehouse-account staff member from a personal alias, taking the org claim from the sign-in email', async () => {
        const staff = person({ email: 'staff@innovationtreehouse.org', mailAliases: [{ id: 1 }], household: { orgMembership: null } });
        prisma.person.findMany = jest.fn().mockResolvedValue([staff]);
        expect(await boundConfig().people?.submitterByEmail('staff.personal@gmail.com')).toMatchObject({ id: 7 });
    });

    it('lowercases a legacy mixed-case sign-in email for the org claim', async () => {
        const staff = person({ email: 'Staff@InnovationTreehouse.org', household: { orgMembership: null } });
        prisma.person.findMany = jest.fn().mockResolvedValue([staff]);
        expect(await boundConfig().people?.submitterByEmail('staff@innovationtreehouse.org')).toMatchObject({ id: 7 });
    });

    it('answers null for an address that is neither the sign-in email nor an approved alias', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([person({ email: 'other@example.org' })]);
        expect(await boundConfig().people?.submitterByEmail('pat@example.org')).toBeNull();
    });

    it.each([
        ['nobody has the address', []],
        ['two people match', [person(), person({ id: 8 })]],
        ['the person is a youth with no role', [person({ dateOfBirth: new Date() })]],
        ['the household is not ACTIVE', [person({ household: { orgMembership: { status: 'REVOKED' } } })]],
        ['the household is DENIED', [person({ household: { orgMembership: { status: 'DENIED' } }, roles: [{ role: 'FINANCE' }] })]],
    ])('answers null when %s', async (_label, rows) => {
        prisma.person.findMany = jest.fn().mockResolvedValue(rows);
        expect(await boundConfig().people?.submitterByEmail('pat@example.org')).toBeNull();
    });

    it.each([
        ['a Board member', person({ roles: [{ role: 'BOARD' }] }), true],
        ['the lead of an active program', person({ programsLed: [{ id: 1, phase: 'RUNNING' }] }), true],
        ['the lead of finished programs only', person({ programsLed: [{ id: 1, phase: 'FINISHED' }] }), false],
        ['anyone else', person({ roles: [{ role: 'FINANCE' }] }), false],
    ])('gives %s the matching mail limit', async (_label, row, raised) => {
        prisma.person.findMany = jest.fn().mockResolvedValue([row]);
        expect(await boundConfig().people?.submitterByEmail('pat@example.org')).toMatchObject({ raisedMailLimit: raised });
    });

    it('leaves the mailbox unbound unless both the refresher and the address are set off-local', () => {
        process.env.CHECKIN_ENV = 'dev';
        process.env.RECEIPT_PROD_MAILBOX_ADDRESS = 'real@example.org';
        delete process.env.GMAIL_REFRESHER_FN;
        process.env.RECEIPT_MAILBOX_ADDRESS = 'receipts@example.org';
        expect(boundConfig().mailbox).toBeUndefined();

        process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
        expect(boundConfig().mailbox).toBeDefined();

        process.env.CHECKIN_ENV = 'local';
        expect(boundConfig().mailbox).toBeUndefined();
    });

    it.each([['dev'], ['stg']])('on %s, refuses the real mailbox and binds only a different one', (env) => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        process.env.CHECKIN_ENV = env;
        process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
        process.env.RECEIPT_MAILBOX_ADDRESS = 'receipts@example.org';
        delete process.env.RECEIPT_PROD_MAILBOX_ADDRESS;
        expect(boundConfig().mailbox).toBeUndefined();

        process.env.RECEIPT_PROD_MAILBOX_ADDRESS = ' Receipts@Example.org ';
        expect(boundConfig().mailbox).toBeUndefined();

        process.env.RECEIPT_PROD_MAILBOX_ADDRESS = 'real@example.org';
        expect(boundConfig().mailbox).toBeDefined();
    });

    it.each([['unset', undefined], ['blank', ''], ['misspelled', 'production'], ['wrong case', 'Prod']])(
        'binds no mailbox when CHECKIN_ENV is %s, though it reads as prod',
        (_label, value) => {
            const error = jest.spyOn(console, 'error').mockImplementation(() => {});
            if (value === undefined) delete process.env.CHECKIN_ENV;
            else process.env.CHECKIN_ENV = value;
            process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
            process.env.RECEIPT_MAILBOX_ADDRESS = 'receipts@example.org';
            delete process.env.RECEIPT_PROD_MAILBOX_ADDRESS;
            expect(boundConfig().mailbox).toBeUndefined();
            expect(error).toHaveBeenCalledWith(expect.stringContaining('CHECKIN_ENV must be prod, dev or stg'));
        },
    );

    it('reads the mailbox trimmed and in its configured case', () => {
        process.env.CHECKIN_ENV = 'prod';
        process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
        process.env.RECEIPT_MAILBOX_ADDRESS = '  Receipts@Example.org \n';
        expect(receiptMailboxConfig()).toEqual({ bound: true, functionName: 'gmail-refresher', mailboxAddress: 'Receipts@Example.org' });
        expect(boundConfig().mailbox).toBeDefined();
        expect(jest.mocked(createGmailReader).mock.calls.at(-1)?.[0]).toBe('Receipts@Example.org');
    });

    it('treats a blank mailbox as not set up', () => {
        process.env.CHECKIN_ENV = 'prod';
        process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
        process.env.RECEIPT_MAILBOX_ADDRESS = '   ';
        expect(receiptMailboxConfig()).toEqual({ bound: false, refused: null });
    });

    it('off prod, refuses the real mailbox when only spaces and case set them apart', () => {
        process.env.CHECKIN_ENV = 'dev';
        process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
        process.env.RECEIPT_MAILBOX_ADDRESS = ' Real@Example.org ';
        process.env.RECEIPT_PROD_MAILBOX_ADDRESS = 'real@example.org';
        expect(receiptMailboxConfig()).toMatchObject({ bound: false, refused: expect.stringContaining('different mailbox') });
    });

    it('hands acknowledgements the trimmed mailbox', async () => {
        process.env.RECEIPT_MAILBOX_ADDRESS = ' receipts@example.org ';
        const ack = { to: 'pat@example.org' } as Parameters<typeof postMailReply>[0];
        await boundConfig().replies?.post(ack, 'key-1');
        expect(postMailReply).toHaveBeenCalledWith(ack, 'receipts@example.org', 'key-1');
    });

    it('binds the real mailbox on prod without the prod-mailbox setting', () => {
        process.env.CHECKIN_ENV = 'prod';
        process.env.GMAIL_REFRESHER_FN = 'gmail-refresher';
        process.env.RECEIPT_MAILBOX_ADDRESS = 'receipts@example.org';
        delete process.env.RECEIPT_PROD_MAILBOX_ADDRESS;
        expect(boundConfig().mailbox).toBeDefined();
    });

    it.each([['prod', 90], ['stg', 30], ['dev', 30], ['local', 30]])('on %s, keeps raw mail %i days, as its bucket does', (env, days) => {
        process.env.CHECKIN_ENV = env;
        expect(boundConfig().rawMailRetentionDays).toBe(days);
    });

    it('dates record retention by the FISCAL_YEAR_END_MONTH env value, June when unset', () => {
        delete process.env.FISCAL_YEAR_END_MONTH;
        expect(boundConfig().fiscalYearEndMonth).toBe(6);
        process.env.FISCAL_YEAR_END_MONTH = '12';
        expect(boundConfig().fiscalYearEndMonth).toBe(12);
    });

    it('attributes mail only to the exact sign-in email, never a pattern-like near match', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([person({ email: 'pat_x@example.org' })]);
        expect(await boundConfig().people?.submitterByEmail('patax@example.org')).toBeNull();
        prisma.person.findMany = jest.fn().mockResolvedValue([person({ email: 'Pat@Example.org' })]);
        expect(await boundConfig().people?.submitterByEmail('pat@example.org')).toMatchObject({ id: 7 });
    });

    it('matches a mixed-case address against the lowercase stored alias', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([person({ mailAliases: [{ id: 1 }] })]);
        await boundConfig().people?.submitterByEmail(' Pat.Personal@Gmail.com ');
        expect(jest.mocked(prisma.person.findMany).mock.calls[0][0]).toMatchObject({
            where: { OR: [{ email: { equals: 'pat.personal@gmail.com' } }, { mailAliases: { some: { address: 'pat.personal@gmail.com' } } }] },
            include: { mailAliases: { where: { address: 'pat.personal@gmail.com' } } },
        });
    });

    it('alerts finance when mail is about to leave the window unread', async () => {
        await boundConfig().alerts?.mailAgingOut({ orgId: 'org', messages: 4, oldestReceivedAt: new Date('2026-10-25T09:00:00Z') });
        const [list, key, values] = jest.mocked(postToList).mock.calls[0];
        expect(list).toBe('finance');
        expect(key).toBe('finance.receiptMailAgeing');
        expect(values).toMatchObject({ messages: '4', since: expect.stringContaining('25 Oct 2026'), actionLink: expect.stringContaining('/receipts/mail') });
    });

    it('resolves once the ageing alert is written, so the mail is marked and a failed send stays on the Problems list', async () => {
        await expect(boundConfig().alerts!.mailAgingOut({ orgId: 'org', messages: 4, oldestReceivedAt: null })).resolves.toBeUndefined();
    });

    it('throws when the ageing alert could not be written, so the mail stays unmarked and is alerted again', async () => {
        jest.mocked(postToList).mockRejectedValueOnce(new Error('db down'));
        await expect(boundConfig().alerts!.mailAgingOut({ orgId: 'org', messages: 4, oldestReceivedAt: null })).rejects.toThrow('db down');
    });

    it('alerts finance and the sysadmins when mail intake pauses', async () => {
        await boundConfig().alerts?.mailHoldCeilingReached({ orgId: 'org', unresolved: 500, waiting: 3 });
        const calls = jest.mocked(postToList).mock.calls;
        expect(calls.map(([list, key]) => [list, key])).toEqual([['finance', 'finance.receiptMailCeiling'], ['sysadmin', 'finance.receiptMailCeiling']]);
        expect(calls[0][2]).toMatchObject({ unresolved: '500', waiting: '3', actionLink: expect.stringContaining('/receipts/mail') });
    });

    it('alerts finance naming the sender who reached the mailed-receipt cap', async () => {
        await boundConfig().alerts?.mailSenderCapReached({ orgId: 'org', senderAddress: 'pat@example.org', waiting: 50, cap: 50 });
        const calls = jest.mocked(postToList).mock.calls;
        expect(calls).toHaveLength(1);
        const [list, key, values] = calls[0];
        expect(list).toBe('finance');
        expect(key).toBe('finance.receiptMailSenderCap');
        expect(values).toMatchObject({ sender: 'pat@example.org', waiting: '50', cap: '50', actionLink: expect.stringContaining('/receipts/mail') });
    });
});

describe('receipt runtime: reimbursee bindings', () => {
    afterEach(() => jest.clearAllMocks());

    const adult = { id: 8, name: 'Sam Lee', dateOfBirth: ADULT_DOB, isDeclaredAdult: false };
    const minor = { id: 9, name: 'Sam Kid', dateOfBirth: new Date(), isDeclaredAdult: false };
    const unknownAge = { id: 10, name: 'Sam Who', dateOfBirth: null, isDeclaredAdult: false };
    // No membership is read: someone without an account is named like any adult.
    const declaredNonMember = { id: 11, name: 'Sam Guest', dateOfBirth: null, isDeclaredAdult: true };

    it('searches live people by name and offers only known adults, members or not, as id and name', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([adult, minor, unknownAge, declaredNonMember]);
        expect(await boundConfig().reimbursees?.search('sam', 20)).toEqual([{ id: 8, name: 'Sam Lee' }, { id: 11, name: 'Sam Guest' }]);
        const query = jest.mocked(prisma.person.findMany).mock.calls[0][0];
        expect(query).toMatchObject({ where: { name: { contains: 'sam', mode: 'insensitive' }, household: { archivedAt: null } } });
        expect(Object.keys(query?.where ?? {}).sort()).toEqual(['household', 'name']);
        expect(query?.take).toBe(500);
    });

    it('caps the search after dropping anyone not known to be an adult', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([minor, adult, declaredNonMember]);
        expect(await boundConfig().reimbursees?.search('sam', 1)).toEqual([{ id: 8, name: 'Sam Lee' }]);
    });

    it('answers who may be an adult among those whose whole name is the one typed', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([adult, { ...minor, name: 'Sam Lee' }, { ...unknownAge, name: 'Sam Lee' }, { ...adult, id: 12, name: 'Sam Leeds' }]);
        expect(await boundConfig().reimbursees?.named(' sam  lee ')).toEqual([{ id: 8, name: 'Sam Lee', isAdult: true }, { id: 10, name: 'Sam Lee', isAdult: false }]);
    });

    it.each([
        ['an adult', adult, true],
        ['a non-member declared adult', declaredNonMember, true],
        ['a minor', minor, false],
        ['someone of unknown age', unknownAge, false],
    ])('names %s by id with whether they are an adult', async (_label, row, isAdult) => {
        prisma.person.findFirst = jest.fn().mockResolvedValue(row);
        expect(await boundConfig().reimbursees?.byId(row.id)).toEqual({ id: row.id, name: row.name, isAdult });
    });

    it('names nobody by id once their record is merged away', async () => {
        prisma.person.findFirst = jest.fn().mockResolvedValue(null);
        expect(await boundConfig().reimbursees?.byId(8)).toBeNull();
        expect(jest.mocked(prisma.person.findFirst).mock.calls[0][0]).toMatchObject({ where: { id: 8 } });
    });
});

describe('receipt runtime: mailed receipt acknowledgements', () => {
    afterEach(() => jest.clearAllMocks());

    it("gives a live person's sign-in email and name", async () => {
        prisma.person.findFirst = jest.fn().mockResolvedValue({ email: 'pat@example.org', name: 'Pat Example' });
        expect(await boundConfig().replies?.contactOf(7)).toEqual({ email: 'pat@example.org', name: 'Pat Example' });
        expect(jest.mocked(prisma.person.findFirst).mock.calls[0][0]).toMatchObject({ where: { id: 7, accounts: { some: {} } } });
    });

    it('gives nobody for a person without an email, without a sign-in, or merged away', async () => {
        prisma.person.findFirst = jest.fn().mockResolvedValue({ email: null, name: 'Kid' });
        expect(await boundConfig().replies?.contactOf(7)).toBeNull();
        prisma.person.findFirst = jest.fn().mockResolvedValue(null);
        expect(await boundConfig().replies?.contactOf(7)).toBeNull();
    });
});

describe('receipt runtime: outcome emails', () => {
    afterEach(() => jest.clearAllMocks());

    it("hands each copy, with its key, to the host's purchase outcome mail and passes on a failed hand-over", async () => {
        const notice = { receiptId: 'r-1', outcome: 'receipt_rejected' as const, uploaderPersonId: 7, reimburseePersonId: 8, retailer: 'Acme', receiptDate: '2026-10-02' };
        jest.mocked(postPurchaseOutcome).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('db down'));
        const mail = boundConfig().outcomeMail;
        await expect(mail?.post(notice, 'uploader', 'k-u')).resolves.toBeUndefined();
        await expect(mail?.post(notice, 'reimbursee', 'k-r')).rejects.toThrow('db down');
        expect(jest.mocked(postPurchaseOutcome).mock.calls).toEqual([[notice, 'uploader', 'k-u'], [notice, 'reimbursee', 'k-r']]);
    });
});

describe('receipt runtime: purchase outcome binding', () => {
    it('joins receiving, the expense and the gift for each receipt asked about', async () => {
        jest.mocked(receivingOutcomes).mockResolvedValue(
            new Map([['r-1', { receiving: 'received', openBackorders: 2 }], ['r-2', { receiving: 'waiting', openBackorders: 0 }]]),
        );
        jest.mocked(expenseOutcomes.forReceipts).mockResolvedValue(new Map([['r-1', { status: 'line_rejected', notes: ['Not a program cost'] }]]));
        jest.mocked(giftOutcomes).mockResolvedValue(new Map());
        const answer = await boundConfig().purchaseOutcomes?.forReceipts(['r-1', 'r-2', 'r-3']);
        expect(answer).toEqual(
            new Map([
                ['r-1', { receiving: 'received', openBackorders: 2, money: { status: 'line_rejected', notes: ['Not a program cost'] }, gift: null }],
                ['r-2', { receiving: 'waiting', openBackorders: 0, money: null, gift: null }],
                ['r-3', { receiving: null, openBackorders: 0, money: null, gift: null }],
            ]),
        );
    });

    it("passes on finance's decision on a gift of goods", async () => {
        jest.mocked(receivingOutcomes).mockResolvedValue(new Map([['r-1', { receiving: 'received', openBackorders: 0 }]]));
        jest.mocked(expenseOutcomes.forReceipts).mockResolvedValue(new Map());
        jest.mocked(giftOutcomes).mockResolvedValue(new Map([['r-1', 'accepted']]));
        expect(await boundConfig().purchaseOutcomes?.forReceipts(['r-1'])).toEqual(
            new Map([['r-1', { receiving: 'received', openBackorders: 0, money: null, gift: 'accepted' }]]),
        );
    });
});

describe('receipt runtime: principal', () => {
    afterEach(() => jest.clearAllMocks());

    it('refuses a session checkin refuses, without reading the Person', async () => {
        jest.mocked(sessionUser).mockResolvedValue(null);
        prisma.person.findFirst = jest.fn();
        expect(await boundConfig().auth?.getPrincipal()).toBeNull();
        expect(prisma.person.findFirst).not.toHaveBeenCalled();
    });

    it('takes names and adulthood from the live Person, roles from the session', async () => {
        jest.mocked(sessionUser).mockResolvedValue({ id: 7, isBoardMember: true } as Session['user']);
        prisma.person.findFirst = jest.fn().mockResolvedValue({ name: 'Pat Example', dateOfBirth: ADULT_DOB, isDeclaredAdult: null, email: 'pat@example.org', _count: { accounts: 1 } });
        expect(await boundConfig().auth?.getPrincipal()).toEqual({
            id: 7,
            name: 'Pat Example',
            firstName: 'Pat',
            lastName: 'Example',
            isAdult: true,
            email: 'pat@example.org',
            isBoardMember: true,
            addsPeople: true,
            cannotSubmit: false,
        });
        expect(jest.mocked(prisma.person.findFirst).mock.calls[0][0]).toMatchObject({ where: { id: 7 } });
    });

    it.each([[true, false], [false, true]])('an adult whose active membership is %s has cannotSubmit %s', async (isActiveOrgMember, cannotSubmit) => {
        jest.mocked(sessionUser).mockResolvedValue({ id: 7, ageBand: 'adult', isActiveOrgMember } as Session['user']);
        prisma.person.findFirst = jest.fn().mockResolvedValue({ name: 'Pat Example', dateOfBirth: ADULT_DOB, isDeclaredAdult: null, email: 'pat@example.org', _count: { accounts: 1 } });
        expect(await boundConfig().auth?.getPrincipal()).toMatchObject({ cannotSubmit });
    });

    it('gives "I am the donor" no email until a sign-in has verified it', async () => {
        jest.mocked(sessionUser).mockResolvedValue({ id: 7 } as Session['user']);
        prisma.person.findFirst = jest.fn().mockResolvedValue({ name: 'Pat Example', dateOfBirth: ADULT_DOB, isDeclaredAdult: null, email: 'pat@example.org', _count: { accounts: 0 } });
        expect((await boundConfig().auth?.getPrincipal())?.email).toBeNull();
    });

    it('refuses a session whose Person is gone', async () => {
        jest.mocked(sessionUser).mockResolvedValue({ id: 7 } as Session['user']);
        prisma.person.findFirst = jest.fn().mockResolvedValue(null);
        expect(await boundConfig().auth?.getPrincipal()).toBeNull();
    });
});

describe('receipt runtime: person ids', () => {
    afterEach(() => jest.clearAllMocks());

    it('names a live id itself, a merged-away id its survivor, and an unknown id nobody', async () => {
        prisma.person.findMany = jest.fn().mockResolvedValue([{ id: 2 }]);
        prisma.person.findUnique = jest.fn().mockImplementation(async ({ where }: { where: { id: number } }) => (where.id === 2 ? { id: 2 } : null));
        prisma.personMerge.findUnique = jest.fn().mockImplementation(async ({ where }: { where: { fromId: number } }) => (where.fromId === 1 ? { toId: 2 } : null));
        const live = await boundConfig().personIds?.liveIds([1, 2, 4]);
        expect(live).toEqual(new Map([[2, 2], [1, 2], [4, null]]));
    });

    it('lists a live person and every id merged into them', async () => {
        prisma.personMerge.findMany = jest.fn().mockResolvedValue([{ fromId: 1 }, { fromId: 3 }]);
        await expect(boundConfig().personIds?.storedIdsOf(2)).resolves.toEqual([2, 1, 3]);
        expect(prisma.personMerge.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { toId: 2 } }));
    });
});

describe('receipt runtime: Problems list dismissals', () => {
    const CAPTURED = new Date('2026-11-01T09:00:00Z');
    type Wanted = { library: string; step: string; itemId: string; failedAt: Date };
    const dismissedAt = (rows: Wanted[]) =>
        jest.fn().mockImplementation(async ({ where }: { where: { OR: Wanted[] } }) =>
            rows
                .filter((d) => where.OR.some((w) => w.library === d.library && w.step === d.step && w.itemId === d.itemId && w.failedAt.getTime() === d.failedAt.getTime()))
                .map((d) => ({ ...d, dismissedAt: CAPTURED })));
    const emails = [
        { id: '3', failedAt: CAPTURED, receivedAt: CAPTURED },
        { id: '7', failedAt: CAPTURED, receivedAt: CAPTURED },
    ];

    afterEach(() => jest.clearAllMocks());

    it('hides a captured email the Board dismissed at its capture time and keeps one not dismissed', async () => {
        prisma.problemDismissal.findMany = dismissedAt([{ library: 'receipt', step: 'mail message', itemId: '3', failedAt: CAPTURED }]);
        await expect(boundConfig().problemDismissals?.withoutDismissed('mail message', emails)).resolves.toEqual([emails[1]]);
    });

    it('keeps a captured email whose dismissal was recorded at a different failure time', async () => {
        prisma.problemDismissal.findMany = dismissedAt([{ library: 'receipt', step: 'mail message', itemId: '3', failedAt: new Date('2026-10-01T09:00:00Z') }]);
        await expect(boundConfig().problemDismissals?.withoutDismissed('mail message', emails)).resolves.toEqual(emails);
    });

    it('keeps a captured email when only another library or step is dismissed under its id', async () => {
        prisma.problemDismissal.findMany = dismissedAt([
            { library: 'expense', step: 'mail message', itemId: '3', failedAt: CAPTURED },
            { library: 'receipt', step: 'flow', itemId: '3', failedAt: CAPTURED },
        ]);
        await expect(boundConfig().problemDismissals?.withoutDismissed('mail message', emails)).resolves.toEqual(emails);
    });
});

describe('receipt runtime: org dates', () => {
    it("hands the library the org's display time zone", async () => {
        await expect(boundConfig().orgDates?.timeZone()).resolves.toBe('America/Chicago');
    });

    it("writes a day in the org's display time zone, not UTC", async () => {
        await expect(boundConfig().orgDates?.day(new Date('2026-11-12T03:00:00Z'))).resolves.toBe(
            new Date('2026-11-12T03:00:00Z').toLocaleDateString(undefined, { timeZone: 'America/Chicago', dateStyle: 'medium' }),
        );
        await expect(boundConfig().orgDates?.day(new Date('2026-11-12T03:00:00Z'))).resolves.toMatch(/11/);
    });
});
