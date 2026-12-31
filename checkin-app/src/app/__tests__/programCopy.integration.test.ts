/**
 * @jest-environment node
 *
 * POST /api/programs with `copyFromProgramId` copies a program: the form's
 * fields, the source's announce opt-in and its volunteers, never its price,
 * enrollments or store ids. A copy states its price or Free, and each volunteer
 * passes the hand-add's gates: a lapsed check is acknowledged, a core volunteer
 * who is not a known adult is copied as a plain one.
 */

import { POST } from '@/app/api/programs/route';
import prisma from '@/lib/prisma';
import { getServerSession } from 'next-auth/next';
import type { NextRequest } from 'next/server';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { signedIn } from '@/test-helpers/signedIn';
import { PRICE_INVALID, PROGRAM_PRICE_REQUIRED } from '@/lib/programs/rules/programPrice';
import { SELF_GRANT_REFUSAL_MESSAGE } from '@/lib/membership/selfGrantGuard';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { fixtureProgramName } from '@/test-helpers/programName';

// A new leader here meets the membership and clearance requirements; leaderEligibility has its own tests.
jest.mock('@/lib/programs/leaderEligibility', () => ({ ...jest.requireActual('@/lib/programs/leaderEligibility'), programLeaderIneligibility: jest.fn().mockResolvedValue(null) }));
jest.mock('@/lib/membership/positionCheck', () => ({ ...jest.requireActual('@/lib/membership/positionCheck'), emailAfterAssignment: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ ...jest.requireActual('@/lib/emailOutbox'), deliverOutbox: jest.fn().mockResolvedValue(undefined) }));
jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/shopify/products', () => ({ ...jest.requireActual('@/lib/shopify/products'), createShopifySingleVariantProgram: jest.fn().mockResolvedValue(null) }));

const TAG = 'program-copy-test';

describe('copying a program', () => {
    let restoreBoundary: () => Promise<void>;
    beforeAll(async () => { restoreBoundary = await setMembershipYearBoundary(); });
    afterAll(async () => { await restoreBoundary(); });

    let boardId: number;
    let leadId: number;
    let coreId: number;
    let plainId: number;
    let youthCoreId: number;
    let sourceId: number;
    const householdIds: number[] = [];

    const adult = async (label: string, extra: { isBoardMember?: boolean; isDeclaredAdult?: boolean; dateOfBirth?: Date } = {}) => {
        const p = await fixtureClient.person.create({
            data: { ...signedIn(), email: `${label}-${TAG}@example.com`, name: label, isDeclaredAdult: true, ...extra, isHouseholdLead: true, household: { create: { name: `${TAG} ${label}` } } },
        });
        householdIds.push(p.householdId);
        return p.id;
    };

    const copy = (body: Record<string, unknown>) => POST(new Request('http://localhost/api/programs', {
        method: 'POST',
        body: JSON.stringify({
            copyFromProgramId: sourceId,
            name: `${TAG} next`,
            leadMentorId: leadId,
            startAt: '2027-01-04',
            endAt: '2027-05-28',
            maxParticipants: 12,
            minAge: 10,
            maxAge: 14,
            orgMemberOnly: true,
            publiclyVisible: true,
            ...body,
        }),
    }) as unknown as NextRequest);

    beforeAll(async () => {
        boardId = await adult('board', { isBoardMember: true });
        leadId = await adult('lead');
        coreId = await adult('core');
        plainId = await adult('plain');
        youthCoreId = await adult('youthcore', { isDeclaredAdult: false, dateOfBirth: new Date('2015-03-01') });
        const source = await prisma.program.create({
            data: {
                appliesToYear: 2026,
                ...fixtureProgramName(`${TAG} source`),
                startAt: new Date('2026-01-05'),
                endAt: new Date('2026-05-29'),
                leadMentorId: leadId,
                orgMemberOnly: true,
                publiclyVisible: true,
                announceOnOpen: true,
                announcedAt: new Date('2025-12-01'),
                phase: 'FINISHED',
                minAge: 10,
                maxAge: 14,
                maxParticipants: 12,
                orgMemberPriceCents: 15000,
                shopifyProductId: 'gid://shopify/Product/source',
                volunteers: { create: [{ personId: coreId, isCore: true }, { personId: plainId, isCore: false }, { personId: youthCoreId, isCore: true }] },
            },
        });
        sourceId = source.id;
    });

    beforeEach(() => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: boardId, isBoardMember: true } });
    });

    afterAll(async () => {
        await prisma.emailOutbox.deleteMany({ where: { about: { contains: TAG } } });
        const programs = await prisma.program.findMany({ where: { name: { startsWith: TAG } }, select: { id: true } });
        const programIds = programs.map((p) => p.id);
        await prisma.programVolunteer.deleteMany({ where: { programId: { in: programIds } } });
        await prisma.program.deleteMany({ where: { id: { in: programIds } } });
        const personIds = [boardId, leadId, coreId, plainId, youthCoreId];
        await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: personIds } }, { affectedEntityId: { in: personIds } }] } });
        await prisma.person.deleteMany({ where: { id: { in: personIds } } });
        await prisma.household.deleteMany({ where: { id: { in: householdIds } } });
    });

    it.each([
        ['neither free nor priced', { free: false }, PROGRAM_PRICE_REQUIRED],
        ['priced below $0', { free: false, orgMemberPrice: '-5', nonOrgMemberPrice: '50' }, PRICE_INVALID],
    ])('refuses a copy that is %s', async (_label, price, message) => {
        const res = await copy(price);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(message);
        expect(await prisma.program.count({ where: { name: `${TAG} next` } })).toBe(0);
    });

    it('404s when the program to copy does not exist', async () => {
        expect((await copy({ copyFromProgramId: 2147483647, free: true })).status).toBe(404);
    });

    it('asks for an acknowledgement naming how many volunteers have a lapsed check', async () => {
        const res = await copy({ free: true });
        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.code).toBe(CHECK_ACKNOWLEDGEMENT_CODE);
        expect(body.error).toMatch(/^2 volunteers aren't current/);
        expect(await prisma.program.count({ where: { name: `${TAG} next` } })).toBe(0);
    });

    it('copies the form, the announce opt-in and the volunteers, and nothing of the old run', async () => {
        const res = await copy({ free: false, orgMemberPrice: '175', acknowledgeCheck: true });
        expect(res.status).toBe(200);
        const { program, copyNotice } = await res.json();
        expect(copyNotice).toMatch(/1 core volunteer was copied as a plain volunteer/);

        const copied = await prisma.program.findUniqueOrThrow({ where: { id: program.id }, include: { volunteers: { orderBy: { personId: 'asc' } } } });
        expect(copied).toMatchObject({
            name: `${TAG} next`,
            leadMentorId: leadId,
            appliesToYear: 2026,
            phase: 'PLANNING',
            enrollmentStatus: 'CLOSED',
            orgMemberOnly: true,
            publiclyVisible: true,
            announceOnOpen: true,
            announcedAt: null,
            minAge: 10,
            maxAge: 14,
            maxParticipants: 12,
            orgMemberPriceCents: 17500,
            nonOrgMemberPriceCents: 17500,
            shopifyProductId: null,
            offSaleAt: null,
        });
        expect(copied.volunteers.map(({ personId, isCore }) => ({ personId, isCore }))).toEqual(
            [{ personId: coreId, isCore: true }, { personId: plainId, isCore: false }, { personId: youthCoreId, isCore: false }].sort((a, b) => a.personId - b.personId),
        );
        const coreEmails = await prisma.emailOutbox.findMany({ where: { templateKey: 'program.coreVolunteerAdded', about: { contains: `${TAG} next` } }, select: { idempotencyKey: true } });
        expect(coreEmails).toEqual([{ idempotencyKey: `core-volunteer-added:${program.id}:${coreId}:copied` }]);

        const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: 'Program', action: 'CREATE', affectedEntityId: program.id } });
        expect(audit.newData).toMatchObject({ copiedFromProgramId: sourceId });

        const source = await prisma.program.findUniqueOrThrow({ where: { id: sourceId }, include: { volunteers: true } });
        expect(source.volunteers).toHaveLength(3);

        const acks = await prisma.auditLog.findMany({ where: { tableName: 'BG_CHECK_ACKNOWLEDGED', affectedEntityId: { in: [coreId, plainId] } } });
        expect(acks).toHaveLength(2);
        expect(source.orgMemberPriceCents).toBe(15000);
    });

    it('refuses a copy that would make the caller a volunteer', async () => {
        await prisma.programVolunteer.create({ data: { programId: sourceId, personId: boardId } });
        try {
            const res = await copy({ name: `${TAG} self`, free: true });
            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe(SELF_GRANT_REFUSAL_MESSAGE);
            expect(await prisma.program.count({ where: { name: `${TAG} self` } })).toBe(0);
        } finally {
            await prisma.programVolunteer.delete({ where: { programId_personId: { programId: sourceId, personId: boardId } } });
        }
    });
});
