/**
 * @jest-environment node
 */
/**
 * Unit tests for the `bgNotice` field of the merge analysis (which date the survivor
 * would adopt in each direction) and the attestation ids on background-check collisions.
 * Other collisions and blocks are in ../../__tests__/route.integration.test.ts.
 */
import type { NextRequest } from 'next/server';
import { GET } from '../route';
import prisma from '@/lib/prisma';
import { judgeLeads } from '@/lib/person/merge/leadBlock';
import { positionMergeBlock } from '@/lib/person/merge/positionBlock';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/person/merge/leadBlock', () => ({ judgeLeads: jest.fn().mockResolvedValue({ block: null, keepGap: null }) }));
jest.mock('@/lib/person/merge/positionBlock', () => ({ positionMergeBlock: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn().mockResolvedValue(0) },
        program: { findMany: jest.fn().mockResolvedValue([]) },
        tool: { findMany: jest.fn().mockResolvedValue([]) },
        event: { findMany: jest.fn().mockResolvedValue([]) },
        backgroundCheckAttestation: { findMany: jest.fn().mockResolvedValue([]) },
        visit: { findFirst: jest.fn().mockResolvedValue(null) },
    },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockSession = require('next-auth/next').getServerSession;
const db = prisma as unknown as {
    person: { findUnique: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
    backgroundCheckAttestation: { findMany: jest.Mock };
};

const RECENT = new Date(Date.now() - 86_400_000);
const LONG_AGO = new Date('2000-01-01T00:00:00.000Z');

type Subject = { lastBackgroundCheck: Date | null; ageToCome?: 'ADULT' | 'CHILD' };

/** Person 1 and person 2, with their date fields served only to the background-check read. */
function mockPeople(subjects: Record<number, Subject>) {
    db.person.findUnique.mockImplementation(async ({ where, select }: { where: { id: number }; select: Record<string, unknown> }) => {
        if ('lastBackgroundCheck' in select) {
            return subjects[where.id];
        }
        return { id: where.id, name: `Person ${where.id}`, household: null, _count: {} };
    });
}

async function analyze() {
    const res = await GET(new Request('http://localhost/api/membership-ops/people/merge/analyze?a=1&b=2') as unknown as NextRequest);
    expect(res.status).toBe(200);
    return res.json();
}

beforeEach(() => {
    mockSession.mockResolvedValue({ user: { id: 9, isSysadmin: true } });
    db.person.findFirst.mockResolvedValue(null);
});

describe('GET merge/analyze bgNotice', () => {
    it('reports the newer date only in the direction that keeps the older record', async () => {
        mockPeople({ 1: { lastBackgroundCheck: null }, 2: { lastBackgroundCheck: RECENT } });
        const { bgNotice } = await analyze();
        expect(bgNotice.aAsKeeper).toEqual({ date: RECENT.toISOString() });
        expect(bgNotice.bAsKeeper).toBeNull();
    });

    it('keeps the raw dates out of the participants payload', async () => {
        mockPeople({ 1: { lastBackgroundCheck: LONG_AGO }, 2: { lastBackgroundCheck: RECENT } });
        const { participants } = await analyze();
        for (const p of participants) expect(p).not.toHaveProperty('lastBackgroundCheck');
    });

    it('is null both ways when neither record has a date', async () => {
        mockPeople({ 1: { lastBackgroundCheck: null }, 2: { lastBackgroundCheck: null } });
        const { bgNotice } = await analyze();
        expect(bgNotice).toEqual({ aAsKeeper: null, bAsKeeper: null });
    });
});

describe('GET merge/analyze background-check collisions', () => {
    type Row = { id: number; processId: number; reviewerId: number; subjectPersonId: number | null };

    async function collisionsFor(rows: Row[]) {
        mockPeople({ 1: { lastBackgroundCheck: null }, 2: { lastBackgroundCheck: null } });
        db.backgroundCheckAttestation.findMany.mockResolvedValueOnce(rows);
        const { collisions } = await analyze();
        return collisions as Array<{ type: string; attestationIds?: number[] }>;
    }

    it("names both reviewers' attestations on a shared review", async () => {
        const collisions = await collisionsFor([
            { id: 11, processId: 7, reviewerId: 1, subjectPersonId: 50 },
            { id: 12, processId: 7, reviewerId: 2, subjectPersonId: 51 },
            { id: 13, processId: 8, reviewerId: 1, subjectPersonId: 50 },
        ]);
        expect(collisions).toEqual([expect.objectContaining({ type: 'bgAttestation', attestationIds: [11, 12] })]);
    });

    it('names the attestation one record reviewed about the other', async () => {
        const collisions = await collisionsFor([
            { id: 21, processId: 7, reviewerId: 1, subjectPersonId: 2 },
        ]);
        expect(collisions).toEqual([expect.objectContaining({ type: 'bgAttestationCrossRole', attestationIds: [21] })]);
    });

    it('names both subject attestations one reviewer made under the same process', async () => {
        const collisions = await collisionsFor([
            { id: 31, processId: 7, reviewerId: 9, subjectPersonId: 1 },
            { id: 32, processId: 7, reviewerId: 9, subjectPersonId: 2 },
            { id: 33, processId: 8, reviewerId: 9, subjectPersonId: 2 },
        ]);
        expect(collisions).toEqual([expect.objectContaining({ type: 'bgAttestationSubject', attestationIds: [31, 32] })]);
    });

    it('reports no collision for unrelated attestations', async () => {
        const collisions = await collisionsFor([
            { id: 41, processId: 7, reviewerId: 1, subjectPersonId: 50 },
            { id: 42, processId: 8, reviewerId: 2, subjectPersonId: 51 },
        ]);
        expect(collisions).toEqual([]);
    });
});

describe('GET merge/analyze age groups', () => {
    it('reports a child and an adult whose ages are both to come, and keeps the groups out of the participants payload', async () => {
        mockPeople({ 1: { lastBackgroundCheck: null, ageToCome: 'CHILD' }, 2: { lastBackgroundCheck: null, ageToCome: 'ADULT' } });
        const { collisions, participants } = await analyze();
        expect(collisions).toEqual([expect.objectContaining({ type: 'ageGroup' })]);
        for (const p of participants) expect(p).not.toHaveProperty('ageToCome');
    });
});

describe('GET merge/analyze Treehouse account household', () => {
    beforeEach(() => db.person.findMany.mockReset());

    /** Person 1 in household 10, holding `household10Emails`; person 2 in `bHousehold`, with `bOthers` more people. */
    function mockHouseholds(household10Emails: string[], bHousehold: number, bOthers = 1) {
        const householdOf: Record<number, number> = { 1: 10, 2: bHousehold };
        db.person.findUnique.mockImplementation(async ({ where, select }: { where: { id: number }; select: Record<string, unknown> }) => {
            if ('lastBackgroundCheck' in select) return { lastBackgroundCheck: null };
            const id = householdOf[where.id];
            const others = where.id === 2 ? Array.from({ length: bOthers }, (_, i) => ({ id: 100 + i, name: `Kin ${i}`, isHouseholdLead: false })) : [];
            const householdMembers = [{ id: where.id, name: `Person ${where.id}`, isHouseholdLead: true }, ...others];
            return { id: where.id, name: `Person ${where.id}`, household: { id, name: `HH ${id}`, orgMembership: null, householdMembers }, _count: {} };
        });
        db.person.findMany.mockImplementation(async ({ where }: { where: { householdId: number } }) =>
            where.householdId === 10 ? household10Emails.map((email) => ({ email })) : [{ email: 'family@example.com' }]);
    }

    it('blocks keeping the Treehouse account when the other record shares a household with others', async () => {
        mockHouseholds(['front-desk@innovationtreehouse.org'], 20);
        const { membershipBlock } = await analyze();
        expect(membershipBlock.aAsKeeper).toMatch(/Treehouse account's household/);
        expect(membershipBlock.bAsKeeper).toBeNull();
    });

    it("allows keeping the Treehouse account when the other record is alone: the account's own duplicate", async () => {
        mockHouseholds(['front-desk@innovationtreehouse.org'], 20, 0);
        const { membershipBlock } = await analyze();
        expect(membershipBlock).toEqual({ aAsKeeper: null, bAsKeeper: null });
    });

    it("blocks a keeper with no sign-in in a family's household from taking a Treehouse sign-in", async () => {
        db.person.findUnique.mockImplementation(async ({ where, select }: { where: { id: number }; select: Record<string, unknown> }) => {
            if ('lastBackgroundCheck' in select) return { lastBackgroundCheck: null };
            const email = where.id === 2 ? 'front-desk@innovationtreehouse.org' : null;
            const household = { id: where.id * 10, name: 'HH', orgMembership: null, householdMembers: [{ id: where.id, name: 'P', isHouseholdLead: true }] };
            return { id: where.id, name: `Person ${where.id}`, email, googleId: null, household, _count: {} };
        });
        db.person.findMany.mockImplementation(async ({ where }: { where: { householdId: number } }) =>
            where.householdId === 20 ? [{ email: 'front-desk@innovationtreehouse.org' }] : []);
        const { membershipBlock } = await analyze();
        expect(membershipBlock.aAsKeeper).toMatch(/Treehouse account's sign-in/);
        expect(membershipBlock.bAsKeeper).toBeNull();
    });

    it('blocks neither direction for two ordinary households', async () => {
        mockHouseholds(['family-a@example.com'], 20);
        const { membershipBlock } = await analyze();
        expect(membershipBlock).toEqual({ aAsKeeper: null, bAsKeeper: null });
    });

    it('blocks neither direction when both records share the household', async () => {
        mockHouseholds(['front-desk@innovationtreehouse.org'], 10);
        const { membershipBlock } = await analyze();
        expect(membershipBlock).toEqual({ aAsKeeper: null, bAsKeeper: null });
        expect(db.person.findMany).not.toHaveBeenCalled();
    });
});

describe('GET merge/analyze household leads', () => {
    it('reports the refusal in the direction it applies to', async () => {
        mockPeople({ 1: { lastBackgroundCheck: null }, 2: { lastBackgroundCheck: null } });
        jest.mocked(judgeLeads).mockImplementation(async (_db, keep) => ({ block: keep.id === 1 ? { status: 400, error: 'no adult lead' } : null, keepGap: null }));
        const { membershipBlock } = await analyze();
        expect(membershipBlock).toEqual({ aAsKeeper: 'no adult lead', bAsKeeper: null });
        jest.mocked(judgeLeads).mockResolvedValue({ block: null, keepGap: null });
    });
});

describe('GET merge/analyze position of trust', () => {
    it('reports the block in the direction it applies to', async () => {
        mockPeople({ 1: { lastBackgroundCheck: null }, 2: { lastBackgroundCheck: null } });
        jest.mocked(positionMergeBlock).mockImplementation(async (_db, keepId) => keepId === 2 ? 'no sign-in' : null);
        const { membershipBlock } = await analyze();
        expect(membershipBlock).toEqual({ aAsKeeper: null, bAsKeeper: 'no sign-in' });
        jest.mocked(positionMergeBlock).mockResolvedValue(null);
    });
});

describe('GET merge/analyze gate', () => {
    beforeEach(() => db.person.findUnique.mockClear());

    it('refuses an anonymous caller with 401', async () => {
        mockSession.mockResolvedValue(null);
        const res = await GET(new Request('http://localhost/api/membership-ops/people/merge/analyze?a=1&b=2') as unknown as NextRequest);
        expect(res.status).toBe(401);
        expect(db.person.findUnique).not.toHaveBeenCalled();
    });

    it('refuses a caller who is neither sysadmin nor board with 403', async () => {
        mockSession.mockResolvedValue({ user: { id: 9, isKeyholder: true, isOperations: true } });
        const res = await GET(new Request('http://localhost/api/membership-ops/people/merge/analyze?a=1&b=2') as unknown as NextRequest);
        expect(res.status).toBe(403);
        expect(db.person.findUnique).not.toHaveBeenCalled();
    });
});
