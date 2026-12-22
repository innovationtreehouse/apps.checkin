/**
 * @jest-environment node
 */
/**
 * Integration tests for MULTI-SELECT household enrollment.
 *
 * The feature lives client-side in programs/[id]/useProgramEnrollment.ts: it loops the
 * single-participant POST /api/programs/[id]/participants once per selected
 * household member. The server route only ever sees one id, so the loop's
 * emergent behavior — several sequential POSTs by one household lead into one
 * program — shows only end to end. This drives that sequence against a
 * real Postgres and pins:
 *   (a) every member's enrollment row persists;
 *   (b) a 409-mixed-with-new pass leaves a consistent set (no dup, new enrolled);
 *   (c) capacity: N selected > remaining seats → PARTIAL enroll up to capacity
 *       (each POST locks+counts independently; the client loop continues past a
 *       400), NOT all-or-nothing.
 */

import { POST } from '@/app/api/programs/[id]/participants/route';
import { POST as requestPlan } from '@/app/api/programs/[id]/request-payment-plan/route';
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { getServerSession } from 'next-auth/next';
import { WITH_EMERGENCY_CONTACT } from '@/test-helpers/emergencyContact';
import { fixtureProgramName } from '@/test-helpers/programName';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));
jest.mock('@/lib/notifications', () => ({
    sendNotification: jest.fn()
}));

describe('Multi-select household enrollment (integration)', () => {
    let leadId: number;
    let depAId: number;
    let depBId: number;
    let depCId: number;

    let freeProgramId: number;
    let cappedProgramId: number;
    let programLeadId: number;

    const TAG = 'household-enroll-test';

    const cleanup = async () => {
        const users = await prisma.person.findMany({
            where: { email: { contains: TAG } },
            select: { id: true }
        });
        const ids = users.map(u => u.id);
        if (ids.length) {
            await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: ids } } });
            await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
        }
        await prisma.program.deleteMany({ where: { name: { contains: 'Household Enroll Test' } } });
        if (ids.length) {
            await prisma.person.deleteMany({ where: { id: { in: ids } } });
        }
    };

    beforeAll(async () => {
        await cleanup();

        // One household: a lead + three adult dependents (no age limits in play).
        const household = await prisma.household.create({ data: { name: "Test HH", ...WITH_EMERGENCY_CONTACT } });
        const lead = await fixtureClient.person.create({
            // Adult DOB: the lead self-enrolls below, and only a known adult may.
            data: {
                email: `lead-${TAG}@example.com`,
                name: 'HH Lead',
                dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                householdId: household.id,
            }
        });
        leadId = lead.id;
        const mkDep = async (label: string) => (await fixtureClient.person.create({
            data: {
                email: `${label}-${TAG}@example.com`,
                name: `Dep ${label}`,
                dateOfBirth: new Date(Date.now() - (30 * 31556952000)),
                householdId: household.id
            }
        })).id;
        depAId = await mkDep('a');
        depBId = await mkDep('b');
        depCId = await mkDep('c');
        await prisma.person.update({
            where: { id: leadId },
            data: { isHouseholdLead: true }
        });

        programLeadId = (await fixtureClient.person.create({
            data: { email: `programlead-${TAG}@example.com`, name: 'Program Lead', isHouseholdLead: true, household: { create: { name: 'Program Lead HH' } } }
        })).id;
        const free = await prisma.program.create({
            data: { leadMentorId: programLeadId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Household Enroll Test Free'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), orgMemberPriceCents: null, nonOrgMemberPriceCents: null }
        });
        freeProgramId = free.id;

        // Cap = 2: the lead will try to enroll 3 members.
        const capped = await prisma.program.create({
            data: { leadMentorId: programLeadId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Household Enroll Test Capped'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), maxParticipants: 2 }
        });
        cappedProgramId = capped.id;
    });

    afterAll(async () => {
        await cleanup();
    });

    const params = (id: number) => ({ params: Promise.resolve({ id: id.toString() }) }) as unknown as never;

    // The client loops this POST per selected member; mirror that here.
    const enroll = (programId: number, participantId: number) => POST(
        new Request(`http://localhost:4000/api/programs/${programId}/participants`, {
            method: 'POST',
            body: JSON.stringify({ personId: participantId })
        }) as unknown as import('next/server').NextRequest,
        params(programId)
    );

    it('(a) persists an enrollment row for every selected household member', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

        for (const pid of [leadId, depAId, depBId, depCId]) {
            const res = await enroll(freeProgramId, pid);
            expect(res.status).toBe(200);
        }

        const rows = await prisma.programParticipant.findMany({
            where: { programId: freeProgramId },
            select: { personId: true }
        });
        expect(rows.map(r => r.personId).sort((x, y) => x - y))
            .toEqual([leadId, depAId, depBId, depCId].sort((x, y) => x - y));
    });

    it('(b) a 409 (already enrolled) mixed with a new member leaves a consistent set — no dup, new enrolled', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

        // depA already enrolled from test (a). Re-selecting it (UI offered it again
        // / override retry) hits the unique PK and must come back a clean 409...
        const dup = await enroll(freeProgramId, depAId);
        expect(dup.status).toBe(409);
        expect((await dup.json()).error).toMatch(/already enrolled/i);

        // ...while a genuinely new member in the same pass still enrolls. (depA..C
        // were all enrolled in (a); use the lead's re-pass shape: drop depB then
        // re-add to prove the new-row path coexists with the 409.)
        await fixtureClient.programParticipant.delete({
            where: { programId_personId: { programId: freeProgramId, personId: depBId } }
        });
        const fresh = await enroll(freeProgramId, depBId);
        expect(fresh.status).toBe(200);

        // Exactly one row for depA (no duplicate) and depB is back.
        expect(await prisma.programParticipant.count({
            where: { programId: freeProgramId, personId: depAId }
        })).toBe(1);
        expect(await prisma.programParticipant.count({
            where: { programId: freeProgramId, personId: depBId }
        })).toBe(1);
    });

    it('(c) selecting more members than remaining seats partially enrolls up to capacity', async () => {
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });

        // Cap = 2, enroll 3 in sequence (the client loop continues past a 400).
        const r1 = await enroll(cappedProgramId, leadId);
        const r2 = await enroll(cappedProgramId, depAId);
        const r3 = await enroll(cappedProgramId, depBId);

        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        // Third exceeds the cap: 400 with requiresOverride, NOT all-or-nothing
        // (the first two stay enrolled).
        expect(r3.status).toBe(400);
        const data = await r3.json();
        expect(data.error).toMatch(/maximum capacity/);
        expect(data.requiresOverride).toBe(true);

        const enrolled = await prisma.programParticipant.findMany({
            where: { programId: cappedProgramId },
            select: { personId: true }
        });
        expect(enrolled).toHaveLength(2);
        expect(enrolled.map(r => r.personId).sort((x, y) => x - y))
            .toEqual([leadId, depAId].sort((x, y) => x - y));
    });

    // Enrolling a member or asking for a payment plan takes on a payment, so a lead
    // of unknown age is refused until they add a date of birth; they stay the lead.
    describe('a lead of unknown age', () => {
        let pricedProgramId: number;

        beforeAll(async () => {
            pricedProgramId = (await prisma.program.create({
                data: { leadMentorId: programLeadId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName('Household Enroll Test Priced'), phase: 'RUNNING', enrollmentStatus: 'OPEN', offSaleAt: new Date('2999-01-01'), nonOrgMemberPriceCents: 5000 }
            })).id;
            await fixtureClient.programParticipant.create({ data: { programId: pricedProgramId, personId: depBId, status: 'PENDING', pendingSince: new Date() } });
            await prisma.person.update({ where: { id: leadId }, data: { dateOfBirth: null, isDeclaredAdult: false } });
            // A second, adult lead keeps the household able to enroll at all, so the refusal is about this lead's own age.
            await prisma.person.update({ where: { id: depAId }, data: { isHouseholdLead: true } });
            (getServerSession as jest.Mock).mockResolvedValue({ user: { id: leadId } });
        });

        it('is refused when enrolling a household member, and nothing is claimed', async () => {
            const res = await enroll(pricedProgramId, depCId);
            expect(res.status).toBe(403);
            expect((await res.json()).error).toMatch(/Add your date of birth/);
            expect(await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: pricedProgramId, personId: depCId } } })).toBeNull();
        });

        it('is refused when requesting a payment plan, and the place is unchanged', async () => {
            const res = await requestPlan(
                new Request(`http://localhost:4000/api/programs/${pricedProgramId}/request-payment-plan`, {
                    method: 'POST',
                    body: JSON.stringify({ personId: depBId, kind: 'SCHOLARSHIP' })
                }) as unknown as import('next/server').NextRequest,
                params(pricedProgramId)
            );
            expect(res.status).toBe(403);
            expect((await res.json()).error).toMatch(/Add your date of birth/);
            const row = await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: pricedProgramId, personId: depBId } }, select: { isPaymentPlanRequested: true } });
            expect(row?.isPaymentPlanRequested).toBe(false);
            expect((await prisma.person.findUnique({ where: { id: leadId }, select: { isHouseholdLead: true } }))?.isHouseholdLead).toBe(true);
        });
    });
});
