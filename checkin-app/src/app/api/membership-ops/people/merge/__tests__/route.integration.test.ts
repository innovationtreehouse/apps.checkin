/**
 * @jest-environment node
 *
 * Node, not jsdom: the route's graph reaches @aws-sdk/client-s3 (via external.ts ->
 * agreementDocument), and jsdom resolves the SDK's `browser` export condition to an
 * ESM build jest cannot transform. Every SDK-touching suite here runs on node.
 */
import { backendPid, waitersBehind } from "@checkin/pg-test-harness/lockGate";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { POST } from "../route";
import { POST as moveParticipant } from "../../[id]/household/route";
import { POST as archiveHouseholdPOST } from "../../../households/[id]/archive/route";
import { POST as householdStatusPOST } from "../../../households/route";
import { POST as addLeadPOST } from "@/app/api/household/lead/route";
import { GET as analyzeGET } from "../analyze/route";
import prisma from "@/lib/prisma";
import type { TxClient } from "@/lib/db-client";
import { resolveMergedPerson } from "@/lib/person/mergeChain";
import { getServerSession } from "next-auth/next";

jest.mock("next-auth/next");
const mockGetServerSession = getServerSession as jest.Mock;

// The household settle after a merge converges a held application, which sends the
// family a payment-open notice. Stub the transport, as every other membership suite does.
jest.mock("@/lib/email", () => ({ runPaced: (tasks: Array<() => Promise<unknown>>) => Promise.all(tasks.map((t) => t())), sendEmail: jest.fn().mockResolvedValue(true) }));

// runMatchAudit gates on mirror.isConfigured() before touching the
// enrollment sweep this test cares about. The mirror itself (order-side) isn't
// under test, so it's stubbed to a trivial "configured, no orders"
// shape — real Prisma still runs the enrollment/membership queries against the
// live test DB, which is what actually proves the filter.
jest.mock("@/lib/shopifyRead/client", () => ({
    isConfigured: () => true,
    lineVariantStats: async () => ({ lines: 0, withVariant: 0 }),
    ordersForVariants: async () => [],
    orderLegacyIdsPresent: async () => new Set<string>(),
    ordersByLegacyIds: async () => [],
    minRealOrderLegacyId: async () => null,
}));
// The merge recalls an archived duplicate agreement's Zoho request after commit; spy on it.
jest.mock("@/lib/membership/keyVolunteer", () => ({
    ...jest.requireActual("@/lib/membership/keyVolunteer"),
    recallSigningRequests: jest.fn().mockResolvedValue(undefined),
}));
import { recallSigningRequests } from "@/lib/membership/keyVolunteer";
import { createKva } from "@/lib/membership/keyVolunteerProcess";
import { systemActor } from "@/lib/auditActor";
const mockRecallSigningRequests = recallSigningRequests as jest.Mock;
import { runMatchAudit } from "@/lib/finance/matchAudit";
import { orgMembershipStatusBlocksLogin } from "@/lib/orgMembership";
import { canReviewBackgroundChecks } from "@/lib/membership/review";
import { executeMerge, prepareMerge } from "@/lib/person/merge/execute";
import type { OrgMembershipProcessStatus, OrgMembershipStatus } from "@/generated/prisma/client";
import { fixtureClient } from "@/lib/dev/fixtureClient";
import { signedIn } from "@/test-helpers/signedIn";
import { toolNameFields } from "@/lib/shop/toolName";
import { TEST_MEMBERSHIP_YEAR, testMembershipYear } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { LEAD_WITH_EMAIL_REQUIRED } from '@/lib/household/leads';
import { HOUSEHOLD_LEAD_WITH_OTHERS_CODE } from '@/lib/person/merge/mergeRefusalCodes';
import { fixtureProgramName } from '@/test-helpers/programName';
import { createFixtureLeader, deleteFixtureLeader } from '@/test-helpers/programLeader';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { HOUSEHOLD_LEAD_NAME, householdWithLead } from "@/test-helpers/householdLead";

// Base fixture participants differ on name+email by design (realistic collision
// data for the field-picker tests below). name is a per-field conflict and both
// sides carry a login identity (an email), so a merge needs *some* resolution for
// both — default to "keep" for name and the identity unit; tests that specifically
// exercise fieldChoices validation pass their own map (including `{}` to
// deliberately hit the "missing choice" 400).
function mergeReq(keepId: number, mergeId: number, fieldChoices: Record<string, string> = { name: "keep", identity: "keep" }, emailChangeReason = "Same person, duplicate record") {
    return new Request("http://localhost/api/membership-ops/people/merge", {
        method: "POST",
        body: JSON.stringify({ keepId, mergeId, fieldChoices, emailChangeReason })
    }) as unknown as import("next/server").NextRequest;
}

function analyzeReq(a: number, b: number) {
    return new Request(`http://localhost/api/membership-ops/people/merge/analyze?a=${a}&b=${b}`) as unknown as import("next/server").NextRequest;
}

// The holder and the merge take both of the app pool's connections, so the gate polls on its own.
const observer = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
afterAll(() => observer.$disconnect());

/** The merge was refused: the Person row is still there and no archive row names it. */
async function expectNotMerged(id: number): Promise<void> {
    expect(await prisma.person.findUnique({ where: { id }, select: { id: true } })).not.toBeNull();
    expect(await prisma.personMerge.findUnique({ where: { fromId: id } })).toBeNull();
}

/** The merged-away Person row is gone and the archive names its survivor. */
async function expectMergedAway(id: number, survivorId: number): Promise<void> {
    expect(await prisma.person.findUnique({ where: { id } })).toBeNull();
    expect((await prisma.personMerge.findUnique({ where: { fromId: id } }))?.toId).toBe(survivorId);
}

let programLeaderId: number;
beforeAll(async () => { programLeaderId = await createFixtureLeader(fixtureClient, 'Merge Program Leader'); });
afterAll(() => deleteFixtureLeader(fixtureClient, programLeaderId));

describe("Merge Participants API", () => {
    let pKeepId: number;
    let pMergeId: number;
    let householdId: number;
    let actorId: number;
    // Extra rows/ids a given test creates beyond the base fixture — cleaned up
    // generically in afterEach so each test doesn't hand-roll teardown ordering.
    let extraPersonIds: number[];
    let extraHouseholdIds: number[];
    let createdProgramId: number | undefined;
    let createdToolId: number | undefined;
    let createdEventId: number | undefined;
    let createdCorporationId: number | undefined;
    let createdBucketIds: number[];
    let createdProcessIds: number[];

    beforeEach(async () => {
        extraPersonIds = [];
        extraHouseholdIds = [];
        createdProgramId = undefined;
        createdToolId = undefined;
        createdEventId = undefined;
        createdCorporationId = undefined;
        createdBucketIds = [];
        createdProcessIds = [];

        // Neither merge subject is a lead: the route refuses merging away a lead whose household needs one.
        householdId = await householdWithLead(fixtureClient, { name: "Merge Test Household" });

        // The actor lives OUTSIDE the merge subjects' household: the route refuses any
        // merge touching the actor's own household (conflict of interest).
        const actor = await fixtureClient.person.create({
            data: {
                name: "Board Actor", email: "actor@example.com", isBoardMember: true, isHouseholdLead: true,
                householdId: await makeHousehold("Merge Test Actor Household"),
            }
        });
        actorId = actor.id;

        mockGetServerSession.mockResolvedValue({
            user: { id: actorId, email: "actor@example.com", isBoardMember: true }
        });

        const pKeep = await fixtureClient.person.create({
            data: { ...signedIn(), name: "Keep User", email: "keep@example.com", householdId }
        });
        pKeepId = pKeep.id;

        const pMerge = await fixtureClient.person.create({
            data: { name: "Merge User", email: "merge@example.com", phone: "123-456-7890", householdId }
        });
        pMergeId = pMerge.id;
    });

    /** A second household for the membership-guard tests; no OrgMembership row reads as NONE. */
    async function makeHousehold(name: string, status?: OrgMembershipStatus): Promise<number> {
        const hh = await prisma.household.create({ data: { name } });
        extraHouseholdIds.push(hh.id);
        if (status) await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: hh.id, status } });
        return hh.id;
    }

    afterEach(async () => {
        const personIds = [pKeepId, pMergeId, actorId, ...extraPersonIds];

        // RESTRICT-FK children must go before their Person rows.
        await prisma.backgroundCheckAttestation.deleteMany({ where: { OR: [{ reviewerId: { in: personIds } }, { subjectPersonId: { in: personIds } }] } });
        await prisma.rawBadgeLog.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.budgetOwnerTreasurer.deleteMany({ where: { budgetOwnerId: { in: createdBucketIds } } });
        await prisma.budgetOwner.deleteMany({ where: { id: { in: createdBucketIds } } });
        await prisma.corporationLead.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.corporationMember.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.trustedAdultReview.deleteMany({ where: { householdId } });
        await prisma.trustedAdult.deleteMany({ where: { householdId } });
        await prisma.toolStatus.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.rSVP.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.visit.deleteMany({ where: { personId: { in: personIds } } });
        await fixtureClient.programParticipant.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.programVolunteer.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.programAdministrator.deleteMany({ where: { personId: { in: personIds } } });
        await prisma.reservationNotice.deleteMany({ where: { personId: { in: personIds } } });
        await deleteProcessesWithDependents(fixtureClient, { where: { OR: [{ id: { in: createdProcessIds } }, { subjectPersonId: { in: personIds } }] } });
        await prisma.signingRequest.deleteMany({ where: { OR: [{ id: { in: createdProcessIds } }, { subjectPersonId: { in: personIds } }] } });
        await prisma.auditLog.deleteMany({ where: { actorId } });
        // PersonMerge.toId is RESTRICT, so the archive row outranks its survivor here
        // exactly as it will in prod — teardown has to clear it first.
        await prisma.personMerge.deleteMany({ where: { OR: [{ toId: { in: personIds } }, { fromId: { in: personIds } }] } });
        if (createdEventId) await prisma.event.deleteMany({ where: { id: createdEventId } });
        if (createdProgramId) await prisma.program.deleteMany({ where: { id: createdProgramId } });
        // Account/Session cascade-delete with their Person; no manual step needed.
        await prisma.person.deleteMany({ where: { OR: [{ id: { in: personIds } }, { householdId }] } });

        if (createdToolId) await prisma.tool.deleteMany({ where: { id: createdToolId } });
        if (createdCorporationId) await prisma.corporation.deleteMany({ where: { id: createdCorporationId } });
        await deleteMembershipsWithDependents(fixtureClient, { householdId: { in: [householdId, ...extraHouseholdIds] } });
        if (householdId) await prisma.household.deleteMany({ where: { id: householdId } });
        if (extraHouseholdIds.length) await prisma.household.deleteMany({ where: { id: { in: extraHouseholdIds } } });
    });

    it("should successfully merge two participants", async () => {
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date() } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.success).toBe(true);

        const visits = await prisma.visit.findMany({ where: { personId: pKeepId } });
        expect(visits.length).toBe(1);

        const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
        expect(kept?.phone).toBe("123-456-7890");

        await expectMergedAway(pMergeId, pKeepId);
    });

    describe("emergency-contact flags", () => {
        function contactFlaggedFor(personId: number, fields: { phone: string; phoneDigits: string; email?: string }) {
            return prisma.emergencyContact.create({
                data: {
                    householdId, name: "Merge Test Contact", ...fields, emailNorm: fields.email ?? null,
                    conflictParticipantId: personId, conflictedAt: new Date(),
                },
            });
        }

        it("re-points a flag on the merged-away record to the keeper who takes its phone", async () => {
            const contact = await contactFlaggedFor(pMergeId, { phone: "123-456-7890", phoneDigits: "1234567890" });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const after = await prisma.emergencyContact.findUniqueOrThrow({ where: { id: contact.id } });
            expect(after.conflictParticipantId).toBe(pKeepId);
        });

        it("clears a flag on the merged-away record once no member matches the contact", async () => {
            const contact = await contactFlaggedFor(pMergeId, { phone: "555-555-0142", phoneDigits: "5555550142", email: "merge@example.com" });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const after = await prisma.emergencyContact.findUniqueOrThrow({ where: { id: contact.id } });
            expect(after.conflictParticipantId).toBeNull();
        });
    });

    it("refuses with 409 when the keeper is merged away between the pre-check and the transaction", async () => {
        const other = await fixtureClient.person.create({ data: { name: "Other Keeper", email: "other-keeper@example.com", householdId } });
        extraPersonIds.push(other.id);
        const realTransaction = prisma.$transaction.bind(prisma) as (fn: unknown) => Promise<unknown>;
        const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async (fn: unknown) => {
            await prisma.personMerge.create({ data: { fromId: pKeepId, toId: other.id, snapshot: {} } });
            await prisma.person.delete({ where: { id: pKeepId } });
            return realTransaction(fn);
        }) as unknown as typeof prisma.$transaction);
        try {
            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(409);
        } finally {
            spy.mockRestore();
        }
        await expectNotMerged(pMergeId);
    });

    it("logs an unexpected failure where the Board can read it, keeps its details out of the response and merges nothing", async () => {
        const message = "merge test: connection lost";
        const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async () => {
            throw new Error(message);
        }) as unknown as typeof prisma.$transaction);
        try {
            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(500);
            expect(await res.json()).toEqual({ error: "Failed to merge participants — check server logs for details." });
        } finally {
            spy.mockRestore();
        }
        const { count } = await prisma.errorLog.deleteMany({ where: { message, route: "POST /api/membership-ops/people/merge" } });
        expect(count).toBe(1);
        await expectNotMerged(pMergeId);
    });

    it("refuses with 400 when the merged-away record's household is denied between the pre-check and the transaction", async () => {
        const otherHh = await makeHousehold("Merge Test Later Denied Household");
        await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: otherHh, isHouseholdLead: true } });
        const realTransaction = prisma.$transaction.bind(prisma) as (fn: unknown) => Promise<unknown>;
        const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async (fn: unknown) => {
            await fixtureClient.orgMembership.upsert({ where: { householdId: otherHh }, create: { memberSince: new Date("2026-01-01"), householdId: otherHh, status: "DENIED" }, update: {} });
            return realTransaction(fn);
        }) as unknown as typeof prisma.$transaction);
        try {
            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain("DENIED");
        } finally {
            spy.mockRestore();
        }
        await expectNotMerged(pMergeId);
        expect((await prisma.person.findUnique({ where: { id: pMergeId }, select: { email: true } }))?.email).toBe("merge@example.com");
    });

    it("refuses with 409 when the merged-away record changes household between the pre-check and the transaction", async () => {
        const movedTo = await makeHousehold("Merge Test Moved Household");
        const realTransaction = prisma.$transaction.bind(prisma) as (fn: unknown) => Promise<unknown>;
        const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async (fn: unknown) => {
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: movedTo, isHouseholdLead: true } });
            return realTransaction(fn);
        }) as unknown as typeof prisma.$transaction);
        try {
            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain("changed household");
        } finally {
            spy.mockRestore();
        }
        await expectNotMerged(pMergeId);
    });

    it("waits on a deny holding the merged-away household's membership row, then refuses", async () => {
        const otherHh = await makeHousehold("Merge Test Deny In Flight Household", "NONE");
        await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: otherHh, isHouseholdLead: true } });
        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let lockHeld!: (pid: number) => void;
        const locked = new Promise<number>((r) => (lockHeld = r));
        // Stands in for a deny with no BOARD rows to lock: it holds only the membership row.
        const deny = fixtureClient.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "OrgMembership" WHERE "householdId" = ${otherHh} FOR UPDATE`;
            lockHeld(await backendPid(tx));
            await released;
            await tx.orgMembership.update({ where: { householdId: otherHh }, data: { status: "DENIED" } });
        }, { timeout: 20_000 });
        const holderPid = await locked;

        const merge = POST(mergeReq(pKeepId, pMergeId));
        try {
            await waitersBehind(observer, holderPid);
        } finally {
            release();
        }
        await deny;

        const res = await merge;
        expect(res.status).toBe(400);
        expect((await res.json()).error).toContain("DENIED");
        await expectNotMerged(pMergeId);
    });

    it("takes the household's membership row before its application row, so a payment holding the membership does not deadlock it", async () => {
        const otherHh = await makeHousehold("Merge Test Payment In Flight Household", "NONE");
        const otherLead = await fixtureClient.person.create({ data: { name: "Payment In Flight Lead", householdId: otherHh, isHouseholdLead: true } });
        extraPersonIds.push(otherLead.id);
        await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: otherHh } });
        const membership = await prisma.orgMembership.findUniqueOrThrow({ where: { householdId: otherHh } });
        const process = await fixtureClient.orgMembershipProcess.create({
            data: { orgMembershipId: membership.id, kind: "INITIAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'PENDING_PAYMENT'), contractSignedAt: new Date(), zohoSignerPersonId: pMergeId },
        });
        createdProcessIds.push(process.id);
        let release!: () => void;
        const released = new Promise<void>((r) => (release = r));
        let lockHeld!: (pid: number) => void;
        const locked = new Promise<number>((r) => (lockHeld = r));
        // Stands in for settle(): the membership row, then the application row.
        const payment = prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "OrgMembership" WHERE id = ${membership.id} FOR UPDATE`;
            lockHeld(await backendPid(tx));
            await released;
            await tx.$queryRaw`SELECT id FROM "OrgMembershipProcess" WHERE id = ${process.id} FOR UPDATE`;
        }, { timeout: 20_000 });
        const holderPid = await locked;

        const merge = POST(mergeReq(pKeepId, pMergeId));
        try {
            await waitersBehind(observer, holderPid);
        } finally {
            release();
        }
        await expect(payment).resolves.toBeUndefined();

        expect((await merge).status).toBe(200);
        expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: process.id } })).zohoSignerPersonId).toBe(pKeepId);
    });

    // The PersonMerge archive, the only record a merge leaves of
    // the merged-away person once its Person row is deleted.
    describe("PersonMerge archive", () => {
        it("writes exactly one archive row, snapshotting identity as it stood", async () => {
            // UTC midnight: lastBackgroundCheck is @db.Date, so that is what the
            // column round-trips and what the snapshot must carry.
            const bgDate = new Date("2026-03-04T00:00:00.000Z");
            await fixtureClient.person.update({
                where: { id: pMergeId },
                data: { lastBackgroundCheck: bgDate, dateOfBirth: new Date("1990-01-01"), isKeyholder: true },
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const rows = await prisma.personMerge.findMany({ where: { fromId: pMergeId } });
            expect(rows).toHaveLength(1);
            expect(rows[0].toId).toBe(pKeepId);
            expect(rows[0].mergedAt).toBeInstanceOf(Date);

            // Exact shape, not a subset: dateOfBirth stays OUT, and only an exhaustive
            // key assertion catches it being added, which would silently re-tier the whole Json column from pii to personal.
            expect(rows[0].snapshot).toEqual({
                name: "Merge User",
                email: "merge@example.com",
                lastBackgroundCheck: bgDate.toISOString(),
                isSysadmin: false,
                isBoardMember: false,
                isKeyholder: true,
                isBackgroundCheckReviewer: false,
            });
        });

        // The snapshot is taken BEFORE step 1's CAS, which mangles the email to
        // merged-*@deleted.invalid and zeroes the role mirrors. Archiving the
        // post-CAS row would record the sentinel address as the person's identity.
        it("snapshots the pre-merge identity, not the cleared merged-away record", async () => {
            await POST(mergeReq(pKeepId, pMergeId));

            const row = await prisma.personMerge.findUnique({ where: { fromId: pMergeId } });
            const snap = row?.snapshot as { email: string };
            expect(snap.email).toBe("merge@example.com");
            expect(snap.email).not.toContain("deleted.invalid");
        });

        it("carries a null lastBackgroundCheck through rather than dropping the key", async () => {
            await POST(mergeReq(pKeepId, pMergeId));

            const row = await prisma.personMerge.findUnique({ where: { fromId: pMergeId } });
            expect(row?.snapshot).toMatchObject({ lastBackgroundCheck: null });
        });

        // Someone who scanned a badge and visited: every RESTRICT relation moves
        // first, so the delete goes through. If this starts failing, a new Person
        // FK arrived without a merge disposition.
        it("deletes the merged-away Person row, badge history and all", async () => {
            await prisma.rawBadgeLog.create({ data: { personId: pMergeId, location: "Main Entrance" } });
            await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date() } });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            await expectMergedAway(pMergeId, pKeepId);
            expect(await prisma.rawBadgeLog.count({ where: { personId: pKeepId } })).toBe(1);
            expect(await prisma.visit.count({ where: { personId: pKeepId } })).toBe(1);
        });

        // The badge scan path: an id with no Person row resolves through the archive.
        it("resolves a badge for the merged-away id to the survivor through the archive", async () => {
            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const resolved = await resolveMergedPerson(pMergeId);
            expect(resolved).toMatchObject({ kind: "live", hops: 1 });
            expect(resolved.kind === "live" && resolved.person.id).toBe(pKeepId);
        });

        // A row that lands on the merged-away record after the moves read their
        // sources would block the delete; the merge refuses and rolls back.
        it("refuses with 409 and rolls back when a RESTRICT reference arrives after the moves", async () => {
            // The merge's own transaction client, except that archiving the merge
            // first writes a badge scan for the merged-away id.
            const bound = (target: object, prop: string | symbol): unknown => {
                const value: unknown = Reflect.get(target, prop);
                return typeof value === "function" ? value.bind(target) : value;
            };
            const withLateScan = (tx: TxClient) => new Proxy(tx, {
                get(target, prop) {
                    if (prop !== "personMerge") return bound(target, prop);
                    return new Proxy(target.personMerge, {
                        get(delegate, method) {
                            if (method !== "create") return bound(delegate, method);
                            return async (args: Parameters<typeof delegate.create>[0]) => {
                                await target.rawBadgeLog.create({ data: { personId: pMergeId, location: "Late Scan" } });
                                return delegate.create(args);
                            };
                        },
                    });
                },
            });
            const realTransaction = prisma.$transaction.bind(prisma) as (fn: (tx: TxClient) => Promise<unknown>) => Promise<unknown>;
            const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async (fn: (tx: TxClient) => Promise<unknown>) =>
                realTransaction((tx) => fn(withLateScan(tx)))) as unknown as typeof prisma.$transaction);
            try {
                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(409);
                expect((await res.json()).error).toContain("changed while merging");
            } finally {
                spy.mockRestore();
            }
            await expectNotMerged(pMergeId);
            expect(await prisma.personMerge.findUnique({ where: { fromId: pMergeId } })).toBeNull();
            expect(await prisma.rawBadgeLog.count({ where: { personId: pMergeId } })).toBe(0);
        });

        type TxHook = { model: string; method: string; before: (tx: TxClient) => Promise<unknown> };

        /** Runs the merge on its own transaction client, with each hook's `before` run ahead of the first call it names. */
        function hookMergeTransaction(hooks: TxHook[]): jest.SpyInstance {
            const bound = (target: object, prop: string | symbol): unknown => {
                const value: unknown = Reflect.get(target, prop);
                return typeof value === "function" ? value.bind(target) : value;
            };
            const pending = new Set(hooks);
            const withHooks = (tx: TxClient) => new Proxy(tx, {
                get(target, prop) {
                    const modelHooks = [...pending].filter(h => h.model === prop);
                    if (modelHooks.length === 0) return bound(target, prop);
                    return new Proxy(Reflect.get(target, prop) as object, {
                        get(delegate, method) {
                            const hook = modelHooks.find(h => h.method === method && pending.has(h));
                            if (!hook) return bound(delegate, method);
                            const call = bound(delegate, method) as (...args: unknown[]) => Promise<unknown>;
                            return async (...args: unknown[]) => {
                                pending.delete(hook);
                                await hook.before(target);
                                return call(...args);
                            };
                        },
                    });
                },
            });
            const realTransaction = prisma.$transaction.bind(prisma) as (fn: (tx: TxClient) => Promise<unknown>, options?: unknown) => Promise<unknown>;
            // Once: the transaction client inherits this spy, and its savepoints must stay inside the merge's transaction.
            return jest.spyOn(prisma, "$transaction").mockImplementationOnce((async (fn: (tx: TxClient) => Promise<unknown>, options?: unknown) =>
                realTransaction((tx) => fn(withHooks(tx)), options)) as unknown as typeof prisma.$transaction);
        }

        // A level change between the in-lock recheck and the dedupe leaves the row behind.
        it("refuses with 409 before archiving when a same-level tool pair changes level after the recheck", async () => {
            const tool = await prisma.tool.create({ data: toolNameFields("Merge Raced Level Tool") });
            createdToolId = tool.id;
            await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pKeepId, level: "CERTIFIED" } });
            await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pMergeId, level: "CERTIFIED" } });
            let archived = false;
            const spy = hookMergeTransaction([
                {
                    model: "toolStatus", method: "deleteMany",
                    before: (tx) => tx.toolStatus.update({ where: { personId_toolId: { personId: pMergeId, toolId: tool.id } }, data: { level: "BASIC" } }),
                },
                { model: "personMerge", method: "create", before: async () => { archived = true; } },
            ]);
            try {
                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(409);
                expect((await res.json()).error).toContain("changed while merging");
            } finally {
                spy.mockRestore();
            }
            expect(archived).toBe(false);
            await expectNotMerged(pMergeId);
            expect(await prisma.toolStatus.findUnique({ where: { personId_toolId: { personId: pMergeId, toolId: tool.id } } })).toMatchObject({ level: "CERTIFIED" });
        });

        it("puts back everything it moved when it fails partway for an unexpected reason", async () => {
            const message = "merge test: archive write failed";
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });
            await prisma.person.update({ where: { id: pMergeId }, data: { isKeyholder: true } });
            const visit = await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 7200000), departedAt: new Date(Date.now() - 3600000) } });
            const bothRecords = () => prisma.person.findMany({
                where: { id: { in: [pKeepId, pMergeId] } },
                select: { id: true, name: true, email: true, phone: true, isKeyholder: true, roles: { select: { role: true } } },
                orderBy: { id: "asc" },
            });
            const before = await bothRecords();
            // The archive row is written after every move, so all of them are in flight here.
            const spy = hookMergeTransaction([{ model: "personMerge", method: "create", before: async () => { throw new Error(message); } }]);
            try {
                expect((await POST(mergeReq(pKeepId, pMergeId, { name: "merge", identity: "merge" }))).status).toBe(500);
            } finally {
                spy.mockRestore();
            }
            // The failure reached the archive step, and not an earlier one.
            expect((await prisma.errorLog.deleteMany({ where: { message, route: "POST /api/membership-ops/people/merge" } })).count).toBe(1);

            await expectNotMerged(pMergeId);
            expect(await bothRecords()).toEqual(before);
            expect((await prisma.visit.findUniqueOrThrow({ where: { id: visit.id } })).personId).toBe(pMergeId);
            expect(await prisma.auditLog.count({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } })).toBe(0);
        });

        it("refuses with 409 when the merged-away record opens a visit after the recheck while the keeper has one open", async () => {
            await prisma.visit.create({ data: { personId: pKeepId, arrivedAt: new Date(Date.now() - 3600000) } });
            const spy = hookMergeTransaction([{
                model: "visit", method: "updateMany",
                before: (tx) => tx.visit.create({ data: { personId: pMergeId, arrivedAt: new Date() } }),
            }]);
            try {
                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(409);
                expect((await res.json()).error).toContain("both records now have an open visit");
            } finally {
                spy.mockRestore();
            }
            await expectNotMerged(pMergeId);
            expect(await prisma.visit.count({ where: { personId: pMergeId } })).toBe(0);
        });

        // A→B then B→C. The archive answers "where is this person now", so A's row
        // follows B to C; leaving it on B would also pin B's Person row via the
        // RESTRICT on toId, blocking B's delete.
        it("repoints an earlier merge's archive row when its survivor is itself merged away", async () => {
            const pFinal = await fixtureClient.person.create({
                data: { name: "Final User", email: "final@example.com", householdId },
            });
            extraPersonIds.push(pFinal.id);

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
            expect((await POST(mergeReq(pFinal.id, pKeepId))).status).toBe(200);

            expect((await prisma.personMerge.findUnique({ where: { fromId: pMergeId } }))?.toId).toBe(pFinal.id);
            expect((await prisma.personMerge.findUnique({ where: { fromId: pKeepId } }))?.toId).toBe(pFinal.id);
            // fromId is @unique: two merges, two rows, no double-archive.
            expect(await prisma.personMerge.count({ where: { toId: pFinal.id } })).toBe(2);
        });
    });

    it("should write an AuditLog row capturing the merge (matrix 15)", async () => {
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date() } });
        // Authority the merged-away record held: the merge zeroes it, so the audit row is the
        // only place it survives.
        await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });
        await prisma.person.update({ where: { id: pMergeId }, data: { isKeyholder: true } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        const log = await prisma.auditLog.findFirst({
            where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId }
        });
        expect(log).not.toBeNull();
        expect(log?.actorId).toBe(actorId);
        expect(log?.oldData).toMatchObject({ id: pMergeId, name: "Merge User", email: "merge@example.com" });
        const newData = log?.newData as { keepId: number; fieldChoices: Record<string, string>; moved: { visits: number; programParticipants: { migrated: number; left: number } } };
        expect(newData.keepId).toBe(pKeepId);
        expect(newData.fieldChoices).toEqual({ name: "keep", identity: "keep" });
        expect(newData.moved.visits).toBe(1);
        expect(newData.moved.programParticipants).toEqual({ migrated: 0, left: 0 });

        // Full pre-image of the merged-away Person: every field the merge
        // rewrites (merged-away record) or moves (backfill), captured before either update.
        // The four role mirrors are in here because the merge rewrites them on both
        // sides and then deletes the merged-away row, so this row is the only record
        // of what authority it held.
        const PRE_IMAGE_KEYS = [
            "ageToCome", "dateOfBirth", "email", "emailVerified", "googleId",
            "householdId", "id", "image", "isDeclaredAdult", "isHouseholdLead", "lastBackgroundCheck",
            "lastWaiverSign", "name", "phone",
            "isSysadmin", "isBoardMember", "isKeyholder", "isBackgroundCheckReviewer",
        ].sort();
        const oldData = log?.oldData as Record<string, unknown>;
        expect(Object.keys(oldData).sort()).toEqual([...PRE_IMAGE_KEYS, "keeper"].sort());
        expect(oldData.id).toBe(pMergeId);
        expect(oldData.email).toBe("merge@example.com");
        expect(oldData.phone).toBe("123-456-7890");
        // Recoverable authority: true in the pre-image, and the row itself is gone.
        expect(oldData.isKeyholder).toBe(true);
        expect(await prisma.person.findUnique({ where: { id: pMergeId } })).toBeNull();

        // …and the keeper's own pre-image, since a field choice can overwrite it.
        const keeper = oldData.keeper as Record<string, unknown>;
        expect(Object.keys(keeper).sort()).toEqual(PRE_IMAGE_KEYS);
        expect(keeper.id).toBe(pKeepId);
        expect(keeper.name).toBe("Keep User");
    });

    it("should succeed when the MERGED side holds googleId+email and the keeper holds neither (prod P2002 repro)", async () => {
        // The merge clears googleId/email off the merge-side row BEFORE the keeper
        // backfill copies them; the other order trips the @unique constraint and
        // surfaces as a generic 500.
        // Keeper starts with no email/googleId of its own (beforeEach gives it one
        // by default) so the backfill actually has something to copy.
        await prisma.person.update({
            where: { id: pKeepId },
            data: { email: null, googleId: null }
        });
        await prisma.person.update({
            where: { id: pMergeId },
            data: { googleId: "google-conflict-id", email: "conflict@example.com" }
        });

        const req = new Request("http://localhost/api/membership-ops/people/merge", {
            method: "POST",
            // name is a true conflict here (base fixture: "Keep User" vs "Merge
            // User") — the field-picker route 400s without an explicit choice.
            body: JSON.stringify({ keepId: pKeepId, mergeId: pMergeId, fieldChoices: { name: "keep" } })
        }) as unknown as import('next/server').NextRequest;

        const res = await POST(req);
        const data = await res.json();
        // Assert on the pair together so a failure's diff shows the response
        // body.
        expect({ status: res.status, data }).toEqual({ status: 200, data: { success: true } });

        const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
        expect(kept?.googleId).toBe("google-conflict-id");
        expect(kept?.email).toBe("conflict@example.com");

        await expectMergedAway(pMergeId, pKeepId);
    });

    // Decision-bearing collisions refuse the merge.
    it("409s on decision-bearing collisions, naming every collision in the response", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Merge Conflict Program") } });
        createdProgramId = program.id;
        const tool = await prisma.tool.create({ data: toolNameFields("Conflict Tool") });
        createdToolId = tool.id;
        const futureEvent = await prisma.event.create({
            data: { programId: program.id, name: "Future Event", startAt: new Date(Date.now() + 86400000), endAt: new Date(Date.now() + 90000000) },
        });
        createdEventId = futureEvent.id;
        const process = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: await makeHousehold("Requesting Household") } });
        createdProcessIds.push(process.id);

        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pKeepId } });
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pMergeId } });
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pKeepId, level: "BASIC" } });
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pMergeId, level: "MAY_CERTIFY_OTHERS" } });
        await prisma.rSVP.create({ data: { eventId: futureEvent.id, personId: pKeepId, status: "ATTENDING" } });
        await prisma.rSVP.create({ data: { eventId: futureEvent.id, personId: pMergeId, status: "NOT_ATTENDING" } });
        await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: pKeepId, result: "APPROVE" } });
        await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: pMergeId, result: "REJECT" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(409);
        const data = await res.json();
        const types = (data.collisions as { type: string }[]).map(c => c.type).sort();
        expect(types).toEqual(['bgAttestation', 'programParticipant', 'rsvp', 'toolStatus']);
        expect(data.error).toContain("Merge Conflict Program");
        expect(data.error).toContain("Conflict Tool");
        expect(data.error).toContain("Future Event");

        // Nothing moved — pre-transaction refusal.
        await expectNotMerged(pMergeId);
    });

    // Bare-join collisions auto-dedupe — merge succeeds, duplicates deleted.
    it("auto-dedupes bare-join collisions (ProgramVolunteer, CorporationLead, CorporationMember)", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Dedupe Program") } });
        createdProgramId = program.id;
        const corp = await prisma.corporation.create({ data: {} });
        createdCorporationId = corp.id;

        await prisma.programVolunteer.create({ data: { programId: program.id, personId: pKeepId } });
        await prisma.programVolunteer.create({ data: { programId: program.id, personId: pMergeId } });
        await prisma.corporationLead.create({ data: { corporationId: corp.id, personId: pKeepId } });
        await prisma.corporationLead.create({ data: { corporationId: corp.id, personId: pMergeId } });
        await prisma.corporationMember.create({ data: { corporationId: corp.id, personId: pKeepId } });
        await prisma.corporationMember.create({ data: { corporationId: corp.id, personId: pMergeId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        // Duplicates deleted — one row per entity, on the keeper.
        expect(await prisma.programVolunteer.count({ where: { programId: program.id } })).toBe(1);
        expect(await prisma.corporationLead.count({ where: { corporationId: corp.id } })).toBe(1);
        expect(await prisma.corporationMember.count({ where: { corporationId: corp.id } })).toBe(1);

        // Surviving row is on the keeper.
        expect(await prisma.programVolunteer.findUnique({ where: { programId_personId: { programId: program.id, personId: pKeepId } } })).not.toBeNull();
        expect(await prisma.programVolunteer.findUnique({ where: { programId_personId: { programId: program.id, personId: pMergeId } } })).toBeNull();

        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        const newData = log?.newData as { moved: Record<string, { migrated: number; deduped: number }> };
        expect(newData.moved.programVolunteers).toEqual({ migrated: 0, deduped: 1 });
        expect(newData.moved.corporationLeads).toEqual({ migrated: 0, deduped: 1 });
        expect(newData.moved.corporationMembers).toEqual({ migrated: 0, deduped: 1 });
    });

    it("moves a volunteer placement only the merged-away record holds to the keeper", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Volunteer Move Program") } });
        createdProgramId = program.id;
        await prisma.programVolunteer.create({ data: { programId: program.id, personId: pMergeId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect(await prisma.programVolunteer.findMany({ where: { programId: program.id }, select: { personId: true } })).toEqual([{ personId: pKeepId }]);
        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        expect((log?.newData as { moved: { programVolunteers: unknown } }).moved.programVolunteers).toEqual({ migrated: 1, deduped: 0 });
    });

    it("dedupes a same-tool, same-level certification pair onto the keeper", async () => {
        const tool = await prisma.tool.create({ data: toolNameFields("Same Level Tool") });
        createdToolId = tool.id;
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pKeepId, level: "CERTIFIED" } });
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pMergeId, level: "CERTIFIED" } });

        const analyzed = await (await analyzeGET(analyzeReq(pKeepId, pMergeId))).json();
        expect(analyzed.collisions).toEqual([]);

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        await expectMergedAway(pMergeId, pKeepId);

        const rows = await prisma.toolStatus.findMany({ where: { toolId: tool.id } });
        expect(rows).toEqual([expect.objectContaining({ personId: pKeepId, level: "CERTIFIED" })]);

        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        const newData = log?.newData as { moved: Record<string, { migrated: number; deduped: number; left: number }> };
        expect(newData.moved.toolStatuses).toEqual({ migrated: 0, deduped: 1, left: 0 });
    });

    it("repoints a bucket owner and moves or dedupes bucket treasurer rows", async () => {
        const owned = await prisma.budgetOwner.create({ data: { name: "Merge Owned Bucket", ownerId: pMergeId } });
        const shared = await prisma.budgetOwner.create({ data: { name: "Merge Shared Bucket" } });
        const solo = await prisma.budgetOwner.create({ data: { name: "Merge Solo Bucket" } });
        createdBucketIds.push(owned.id, shared.id, solo.id);
        await prisma.budgetOwnerTreasurer.create({ data: { budgetOwnerId: shared.id, personId: pKeepId } });
        await prisma.budgetOwnerTreasurer.create({ data: { budgetOwnerId: shared.id, personId: pMergeId } });
        await prisma.budgetOwnerTreasurer.create({ data: { budgetOwnerId: solo.id, personId: pMergeId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect((await prisma.budgetOwner.findUnique({ where: { id: owned.id } }))?.ownerId).toBe(pKeepId);
        expect(await prisma.budgetOwnerTreasurer.findMany({ where: { budgetOwnerId: { in: [shared.id, solo.id] } }, orderBy: { budgetOwnerId: 'asc' } }))
            .toEqual([{ budgetOwnerId: shared.id, personId: pKeepId }, { budgetOwnerId: solo.id, personId: pKeepId }]);

        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        const newData = log?.newData as { moved: { bucketOwners: number; bucketTreasurers: { migrated: number; deduped: number } } };
        expect(newData.moved.bucketOwners).toBe(1);
        expect(newData.moved.bucketTreasurers).toEqual({ migrated: 1, deduped: 1 });
    });

    it("moves or dedupes program administrators and repoints reservations and their notices", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Reservation Merge Program") } });
        createdProgramId = program.id;
        const child = await fixtureClient.person.create({ data: { name: "Reserved Child", householdId } });
        extraPersonIds.push(child.id);
        await prisma.programAdministrator.create({ data: { programId: program.id, personId: pKeepId } });
        await prisma.programAdministrator.create({ data: { programId: program.id, personId: pMergeId } });
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: child.id, status: "RESERVED", reservedById: pMergeId, reservedAt: new Date() } });
        await prisma.reservationNotice.create({ data: { programId: program.id, personId: pMergeId, kind: "RESERVED" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect(await prisma.programAdministrator.findMany({ where: { programId: program.id } })).toEqual([{ programId: program.id, personId: pKeepId }]);
        expect((await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: program.id, personId: child.id } } }))?.reservedById).toBe(pKeepId);
        expect(await prisma.reservationNotice.findMany({ where: { programId: program.id }, select: { personId: true } })).toEqual([{ personId: pKeepId }]);

        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        const newData = log?.newData as { moved: { placesReserved: number; reservationNotices: number; programAdministrators: { migrated: number; deduped: number } } };
        expect(newData.moved.programAdministrators).toEqual({ migrated: 0, deduped: 1 });
        expect(newData.moved.placesReserved).toBe(1);
        expect(newData.moved.reservationNotices).toBe(1);
    });

    it("moves receipt mail aliases to the keeper and deletes one equal to the keeper's sign-in address", async () => {
        const work = await prisma.personMailAlias.create({ data: { personId: pMergeId, address: "merge-work@example.com", canonicalKey: "merge-work@example.com", addedById: actorId } });
        const sameAsKeeper = await prisma.personMailAlias.create({ data: { personId: pMergeId, address: "keep@example.com", canonicalKey: "keep@example.com", addedById: actorId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect(await prisma.personMailAlias.findMany({ where: { id: { in: [work.id, sameAsKeeper.id] } }, select: { id: true, personId: true } }))
            .toEqual([{ id: work.id, personId: pKeepId }]);
        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        const newData = log?.newData as { moved: { mailAliases: { migrated: number[]; deduped: number[] } } };
        expect(newData.moved.mailAliases).toEqual({ migrated: [work.id], deduped: [sameAsKeeper.id] });
    });

    it("keeps a moved alias's approval", async () => {
        const approvedAt = new Date("2026-10-01T00:00:00Z");
        const alias = await prisma.personMailAlias.create({ data: { personId: pMergeId, address: "approved@example.com", canonicalKey: "approved@example.com", addedById: actorId, approvedAt, approvedById: actorId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect(await prisma.personMailAlias.findUnique({ where: { id: alias.id }, select: { personId: true, approvedAt: true, approvedById: true } }))
            .toEqual({ personId: pKeepId, approvedAt, approvedById: actorId });
    });

    it("deletes an alias already on the keeper that equals the keeper's sign-in address", async () => {
        const onKeeper = await prisma.personMailAlias.create({ data: { personId: pKeepId, address: "keep@example.com", canonicalKey: "keep@example.com", addedById: actorId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect(await prisma.personMailAlias.count({ where: { id: onKeeper.id } })).toBe(0);
    });

    it("reads the keeper's sign-in address after a field choice swaps it", async () => {
        const keeperOld = await prisma.personMailAlias.create({ data: { personId: pMergeId, address: "keep@example.com", canonicalKey: "keep@example.com", addedById: actorId } });
        const keeperNew = await prisma.personMailAlias.create({ data: { personId: pKeepId, address: "merge@example.com", canonicalKey: "merge@example.com", addedById: actorId } });

        const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }));
        expect(res.status).toBe(200);

        expect((await prisma.person.findUnique({ where: { id: pKeepId } }))?.email).toBe("merge@example.com");
        expect(await prisma.personMailAlias.findMany({ where: { id: { in: [keeperOld.id, keeperNew.id] } }, select: { id: true, personId: true } }))
            .toEqual([{ id: keeperOld.id, personId: pKeepId }]);
    });

    // Past RSVP collisions auto-dedupe; future RSVP collisions refuse.
    it("auto-dedupes past RSVP collisions, refuses future RSVP collisions", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("RSVP Program") } });
        createdProgramId = program.id;

        const pastEvent = await prisma.event.create({
            data: { programId: program.id, name: "Past Event", startAt: new Date(Date.now() - 86400000), endAt: new Date(Date.now() - 82800000) },
        });
        createdEventId = pastEvent.id;

        await prisma.rSVP.create({ data: { eventId: pastEvent.id, personId: pKeepId, status: "ATTENDING" } });
        await prisma.rSVP.create({ data: { eventId: pastEvent.id, personId: pMergeId, status: "NOT_ATTENDING" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        // Past RSVP collision auto-deduped: keeper's row survives, merge-side deleted.
        expect(await prisma.rSVP.count({ where: { eventId: pastEvent.id } })).toBe(1);
        expect(await prisma.rSVP.findUnique({ where: { eventId_personId: { eventId: pastEvent.id, personId: pKeepId } } })).not.toBeNull();

        const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
        const newData = log?.newData as { moved: Record<string, { migrated: number; deduped: number; left: number }> };
        expect(newData.moved.rsvps).toEqual({ migrated: 0, deduped: 1, left: 0 });
    });

    // Non-collision move — the row relinks to the keeper, not duplicated.
    it("moves a merged-away-only enrollment/tool/rsvp to the keeper (no collision)", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Non-Collision Program") } });
        createdProgramId = program.id;
        const tool = await prisma.tool.create({ data: toolNameFields("Tool") });
        createdToolId = tool.id;
        const event = await prisma.event.create({
            data: { programId: program.id, name: "Event", startAt: new Date(), endAt: new Date(Date.now() + 3600000) },
        });
        createdEventId = event.id;

        // Only the MERGE side has these — nothing for the keeper to collide with.
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pMergeId } });
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pMergeId, level: "CERTIFIED" } });
        await prisma.rSVP.create({ data: { eventId: event.id, personId: pMergeId, status: "MAYBE" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        expect(await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: program.id, personId: pKeepId } } })).not.toBeNull();
        expect(await prisma.programParticipant.findUnique({ where: { programId_personId: { programId: program.id, personId: pMergeId } } })).toBeNull();
        expect((await prisma.toolStatus.findUnique({ where: { personId_toolId: { personId: pKeepId, toolId: tool.id } } }))?.level).toBe("CERTIFIED");
        expect((await prisma.rSVP.findUnique({ where: { eventId_personId: { eventId: event.id, personId: pKeepId } } }))?.status).toBe("MAYBE");
    });

    describe("when the merged-away record leads a household with other members", () => {
        const adult = { isDeclaredAdult: true };
        const mergedAwayLeads = (data: object = {}) => fixtureClient.person.update({ where: { id: pMergeId }, data: { isHouseholdLead: true, ...adult, ...data } });
        const demoteFixtureLead = () => prisma.person.updateMany({ where: { householdId, name: HOUSEHOLD_LEAD_NAME }, data: { isHouseholdLead: false } });

        async function addMember(toHouseholdId: number, data: object) {
            const { id } = await fixtureClient.person.create({ data: { name: "Other Member", householdId: toHouseholdId, ...data } });
            extraPersonIds.push(id);
            return id;
        }

        /** The merged-away record leads another household, with a child in it and maybe a second lead. */
        async function leadsAnotherHousehold(secondLead?: object) {
            const otherHh = await makeHousehold("Merged-Away Lead Household", "ACTIVE");
            await mergedAwayLeads({ householdId: otherHh });
            await addMember(otherHh, { name: "Child", ageToCome: "CHILD" });
            const spouseId = secondLead ? await addMember(otherHh, { name: "Spouse", isHouseholdLead: true, email: "spouse@example.com", ...adult, ...secondLead }) : null;
            return { otherHh, spouseId };
        }

        async function expectRefused(status: number, error: string) {
            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(status);
            const body = await res.json();
            expect(body.error).toContain(error);
            await expectNotMerged(pMergeId);
            return body;
        }

        it.each([["one way", false], ["the other way", true]])("merges two leads of the same household, %s", async (_label, swapped) => {
            await mergedAwayLeads();
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { isHouseholdLead: true, ...adult } });
            await demoteFixtureLead();
            const [keepId, mergeId] = swapped ? [pMergeId, pKeepId] : [pKeepId, pMergeId];

            expect((await POST(mergeReq(keepId, mergeId))).status).toBe(200);
            await expectMergedAway(mergeId, keepId);
            expect(await prisma.person.findUniqueOrThrow({ where: { id: keepId } })).toMatchObject({ householdId, isHouseholdLead: true });
        });

        it("merges when a spouse still leads the other household, which keeps its membership and members", async () => {
            const { otherHh, spouseId } = await leadsAnotherHousehold({});

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
            await expectMergedAway(pMergeId, pKeepId);
            expect((await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } })).householdId).toBe(householdId);
            expect((await prisma.person.findMany({ where: { householdId: otherHh, isHouseholdLead: true } })).map((p) => p.id)).toEqual([spouseId]);
            expect((await prisma.orgMembership.findUniqueOrThrow({ where: { householdId: otherHh } })).status).toBe("ACTIVE");
        });

        it("refuses when nobody else leads the other household, analyze says the same in that direction only, and the swap it offers works", async () => {
            await leadsAnotherHousehold();
            const { error, code } = await expectRefused(400, "would leave them with no adult lead. Make another adult a lead of that household from the People page first. Or swap which record is kept");
            expect(code).toBe(HOUSEHOLD_LEAD_WITH_OTHERS_CODE);

            const { membershipBlock } = await (await analyzeGET(analyzeReq(pKeepId, pMergeId))).json();
            expect(membershipBlock).toEqual({ aAsKeeper: error, bAsKeeper: null });
            expect((await POST(mergeReq(pMergeId, pKeepId))).status).toBe(200);
        });

        it.each([
            ["is a youth", { isDeclaredAdult: false, ageToCome: "CHILD" }],
            ["has no age on file", { isDeclaredAdult: false }],
        ])("refuses when the remaining lead %s", async (_label, secondLead) => {
            await leadsAnotherHousehold(secondLead);
            await expectRefused(400, "Put an adult's age on file for the other lead of that household");
        });

        it("refuses when the remaining adult lead has no email", async () => {
            await leadsAnotherHousehold({ email: null });
            await expectRefused(409, LEAD_WITH_EMAIL_REQUIRED);
        });

        it("refuses when only the merged-away record leads the household both are in", async () => {
            await mergedAwayLeads();
            await demoteFixtureLead();
            await expectRefused(400, "would leave them with no adult lead");
        });

        it("refuses when a merged-away non-lead's date of birth makes the only adult lead a youth, and analyze says the same", async () => {
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { isHouseholdLead: true, ...adult } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { dateOfBirth: new Date(Date.UTC(new Date().getUTCFullYear() - 10, 0, 1)) } });
            await demoteFixtureLead();
            await addMember(householdId, { name: "Child", ageToCome: "CHILD" });
            const { error } = await expectRefused(400, "would leave the kept record with an age under 18");
            const { membershipBlock } = await (await analyzeGET(analyzeReq(pKeepId, pMergeId))).json();
            expect(membershipBlock.aAsKeeper).toBe(error);
        });

        it("refuses a choice of sign-in that leaves the shared household no lead with an email", async () => {
            await mergedAwayLeads();
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { isHouseholdLead: true, ...adult, email: null, googleId: "merge-test-no-email" } });
            await demoteFixtureLead();
            await expectRefused(409, LEAD_WITH_EMAIL_REQUIRED);
            expect((await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }))).status).toBe(200);
        });

        it("refuses when the remaining lead is removed between the pre-check and the transaction", async () => {
            const { spouseId } = await leadsAnotherHousehold({});
            const realTransaction = prisma.$transaction.bind(prisma) as (fn: unknown) => Promise<unknown>;
            const spy = jest.spyOn(prisma, "$transaction").mockImplementation((async (fn: unknown) => {
                await prisma.person.update({ where: { id: spouseId! }, data: { isHouseholdLead: false } });
                return realTransaction(fn);
            }) as unknown as typeof prisma.$transaction);
            try {
                await expectRefused(400, "would leave them with no adult lead");
                expect(spy).toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });
    });

    describe("archiving the household a merge empties, after the merge", () => {
        type Req = import("next/server").NextRequest;
        const archive = (id: number) =>
            archiveHouseholdPOST(new Request(`http://localhost/api/membership-ops/households/${id}/archive`, { method: "POST" }) as unknown as Req, { params: Promise.resolve({ id: String(id) }) });
        const moveInto = (personId: number, toHouseholdId: number) =>
            moveParticipant(
                new Request(`http://localhost/api/membership-ops/people/${personId}/household`, { method: "POST", body: JSON.stringify({ householdId: toHouseholdId }) }) as unknown as Req,
                { params: Promise.resolve({ id: String(personId) }) },
            );
        const archivedAt = async (id: number) => (await prisma.household.findUnique({ where: { id }, select: { archivedAt: true } }))?.archivedAt ?? null;

        it("archives the emptied household through the Board's archive route, and a later Board move into it is refused", async () => {
            const lonelyHh = await makeHousehold("Merge Test Lonely Household");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: lonelyHh, isHouseholdLead: true } });
            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
            expect(await prisma.person.count({ where: { householdId: lonelyHh } })).toBe(0);

            expect((await archive(lonelyHh)).status).toBe(200);
            expect(await archivedAt(lonelyHh)).not.toBeNull();

            const mover = await fixtureClient.person.create({ data: { name: "Mover", isHouseholdLead: true, householdId: await makeHousehold("Merge Test Mover Household") } });
            extraPersonIds.push(mover.id);
            // 409 where row security does not bind this connection, 404 where it hides the archived row.
            expect([404, 409]).toContain((await moveInto(mover.id, lonelyHh)).status);
            expect((await prisma.person.findUnique({ where: { id: mover.id }, select: { householdId: true } }))?.householdId).not.toBe(lonelyHh);
        });
    });

    // OrgMembership is 1:1 with Household and the merge never moves it: the merged-away
    // record's household keeps its membership, the keeper stays in its own household. Both resulting
    // harms depend on which side is merged away, so the guard is asymmetric.
    describe("household membership guard", () => {
        it("400s when the merged-away record is the last live member of an ACTIVE household (value stranded)", async () => {
            // Sole live member AND lead: nobody is left behind, so the lead rule doesn't refuse it.
            const memberHh = await makeHousehold("Paid Member Household", "ACTIVE");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: memberHh, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("last live member");
            expect(data.error).toContain("ACTIVE");

            // Refused before the transaction: the ACTIVE membership still has a live
            // member, and the surviving human isn't sitting in the NONE household.
            await expectNotMerged(pMergeId);
            expect(await prisma.person.count({ where: { householdId: memberHh } })).toBe(1);

            // The advice is to swap, and the swapped merge goes through.
            expect(data.error).toContain("with nobody in it. Swap which record is kept, then merge.");
            expect((await POST(mergeReq(pMergeId, pKeepId))).status).toBe(200);
            await expectMergedAway(pKeepId, pMergeId);
        });

        describe("when the kept record can't be merged away either", () => {
            type Req = import("next/server").NextRequest;
            const request = (path: string, method: string, body: object) =>
                new Request(`http://localhost${path}`, { method, body: JSON.stringify(body) }) as unknown as Req;
            const assign = (personId: number, toHouseholdId: number) =>
                moveParticipant(request(`/api/membership-ops/people/${personId}/household`, "POST", { householdId: toHouseholdId }), { params: Promise.resolve({ id: String(personId) }) });

            /** Both records lead their own household; the merged-away one is alone in an ACTIVE one. */
            async function twoLeads(keepStatus: OrgMembershipStatus) {
                const keepHh = await makeHousehold("Kept Lead Household", keepStatus);
                const memberHh = await makeHousehold("Lone Member Household", "ACTIVE");
                await fixtureClient.person.update({ where: { id: pKeepId }, data: { householdId: keepHh, isHouseholdLead: true } });
                await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: memberHh, isHouseholdLead: true } });
                return { keepHh, memberHh };
            }

            async function addToHousehold(id: number) {
                const person = await fixtureClient.person.create({ data: { name: "Other Member", email: "other-member@example.com", isDeclaredAdult: true, householdId: id } });
                extraPersonIds.push(person.id);
                return person.id;
            }

            it.each<[string, OrgMembershipStatus]>([
                ["the other members are assigned to the merged-away record's household", "NONE"],
                ["another adult is made a lead", "NONE"],
                ["another adult is made a lead", "ACTIVE"],
            ])("goes through swapped once %s, from a kept household that is %s", async (way, keepStatus) => {
                const { keepHh, memberHh } = await twoLeads(keepStatus);
                const otherId = await addToHousehold(keepHh);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(400);
                expect((await res.json()).error).toContain("The kept record can't be merged away either, because its household's other members would have no adult lead");
                expect((await POST(mergeReq(pMergeId, pKeepId))).status).toBe(400);

                const settled = way === "another adult is made a lead"
                    ? await addLeadPOST(request("/api/household/lead", "POST", { personId: otherId }))
                    : await assign(otherId, memberHh);
                expect(settled.status).toBe(200);

                expect((await POST(mergeReq(pMergeId, pKeepId))).status).toBe(200);
                await expectMergedAway(pKeepId, pMergeId);
            });

            it.each([["both are alone in ACTIVE households", false], ["the kept record leads others in an ACTIVE household", true]] as const)("goes through once the Board settles the memberships, when %s", async (_label, withOthers) => {
                const { keepHh, memberHh } = await twoLeads("ACTIVE");
                if (withOthers) await addToHousehold(keepHh);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(400);
                expect((await res.json()).error).toContain(withOthers ? "the Board must revoke the merged-away record's household's membership" : "The Board must settle the two memberships first");
                expect((await POST(mergeReq(pMergeId, pKeepId))).status).toBe(400);

                const revoked = await householdStatusPOST(request("/api/membership-ops/households", "POST", { householdId: memberHh, active: false, reason: "duplicate membership" }));
                expect(revoked.status).toBe(200);
                expect((await assign(pMergeId, keepHh)).status).toBe(200);

                expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
                await expectMergedAway(pMergeId, pKeepId);
            });
        });

        it("400s on ACTIVE keeper vs ACTIVE merged-away when the merged-away side is its household's last live member", async () => {
            // Equal status on both sides, and still a stranding: the equality alone
            // says nothing about who is left to use the merged-away membership.
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: "ACTIVE" } });
            const otherActive = await makeHousehold("Other Active Household", "ACTIVE");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: otherActive, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(400);
            expect((await res.json()).error).toContain("last live member");
            await expectNotMerged(pMergeId);
        });

        describe("when the merged-away record is alone in a household with an application", () => {
            async function aloneWithApplication(status: OrgMembershipProcessStatus, extra: { paidAt?: Date } = {}) {
                const applicantHh = await makeHousehold("Applicant Household", "NONE");
                await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: applicantHh, isHouseholdLead: true } });
                const membership = await prisma.orgMembership.findUniqueOrThrow({ where: { householdId: applicantHh } });
                const application = await fixtureClient.orgMembershipProcess.create({
                    data: { orgMembershipId: membership.id, kind: "INITIAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', status), ...extra },
                });
                createdProcessIds.push(application.id);
                return application.id;
            }

            it.each([
                ["not yet submitted", "INTAKE", {}],
                ["awaiting payment", "PENDING_PAYMENT", {}],
                ["paid", "PENDING_BG_CLEARANCE", { paidAt: new Date() }],
            ] as const)("409s while the application is %s, and analyze reports it in that direction only", async (_label, status, extra) => {
                const applicationId = await aloneWithApplication(status, extra);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(409);
                expect((await res.json()).error).toContain(`application #${applicationId} is still open`);
                await expectNotMerged(pMergeId);

                const { membershipBlock } = await (await analyzeGET(analyzeReq(pKeepId, pMergeId))).json();
                expect(membershipBlock.aAsKeeper).toContain(`application #${applicationId} is still open`);
                expect(membershipBlock.bAsKeeper).toBeNull();
            });

            it.each([
                ["blocked", "BLOCKED", {}],
                ["paid but unsigned", "PENDING_EXTERNAL_ACTION", { paidAt: new Date() }],
                ["paid and awaiting clearance", "PENDING_BG_CLEARANCE", {}],
            ] as const)("says to swap, not to close, when the application is %s, and the swapped merge goes through", async (_label, status, extra) => {
                const applicationId = await aloneWithApplication(status, extra);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(409);
                const { error } = await res.json();
                expect(error).toContain(`application #${applicationId} is still open`);
                expect(error).toContain("can't be closed. Swap which record is kept");
                expect(error).not.toContain("Close it");
                await expectNotMerged(pMergeId);

                expect((await POST(mergeReq(pMergeId, pKeepId))).status).toBe(200);
                await expectMergedAway(pKeepId, pMergeId);
            });

            it("allows the merge once the application is closed", async () => {
                await aloneWithApplication("ARCHIVED");

                expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
                await expectMergedAway(pMergeId, pKeepId);
            });
        });

        it("allows an ACTIVE household merge when another live member remains", async () => {
            const memberHh = await makeHousehold("Shared Member Household", "ACTIVE");
            const sibling = await fixtureClient.person.create({ data: { name: "Sibling", isHouseholdLead: true, householdId: memberHh } });
            extraPersonIds.push(sibling.id);
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: memberHh } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
            await expectMergedAway(pMergeId, pKeepId);
        });

        it("400s when the merged-away record's household is DENIED and the keeper's is NONE (restriction laundered)", async () => {
            const deniedHh = await makeHousehold("Denied Household", "DENIED");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: deniedHh, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("which restriction applies");
            expect(data.error).toContain("DENIED");

            // The login block is derived live from the person's household (authClaims),
            // so had the merge run, the surviving record would simply not be denied.
            const merged = await prisma.person.findUnique({ where: { id: pMergeId }, include: { household: { include: { orgMembership: true } } } });
            const kept = await prisma.person.findUnique({ where: { id: pKeepId }, include: { household: { include: { orgMembership: true } } } });
            await expectNotMerged(pMergeId);
            expect(orgMembershipStatusBlocksLogin(merged?.household?.orgMembership?.status)).toBe(true);
            expect(orgMembershipStatusBlocksLogin(kept?.household?.orgMembership?.status)).toBe(false);
        });

        it("400s when the KEEPER's household carries the restriction and the merged-away side is weaker", async () => {
            const revokedHh = await makeHousehold("Revoked Household", "REVOKED");
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { householdId: revokedHh, isHouseholdLead: true } });
            const noneHh = await makeHousehold("Plain Household", "NONE");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: noneHh, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("REVOKED");
            expect(data.error).toContain("which restriction applies");
        });

        describe("following the advice about a restricted household until the merge goes through", () => {
            type Req = import("next/server").NextRequest;
            type Step = "deny kept" | "deny merged-away" | "restore kept" | "restore merged-away" | "revoke merged-away" | "add lead" | "swap" | "assign";
            const request = (path: string, method: string, body: object) =>
                new Request(`http://localhost${path}`, { method, body: JSON.stringify(body) }) as unknown as Req;

            it.each<{ keep: OrgMembershipStatus; merge: OrgMembershipStatus; keepLeadsOthers?: boolean; advice: string; steps: Step[] }>([
                { keep: "NONE", merge: "DENIED", advice: "deny the kept record's household too", steps: ["deny kept"] },
                { keep: "NONE", merge: "DENIED", advice: "restore the merged-away record's household, then merge", steps: ["restore merged-away"] },
                { keep: "ACTIVE", merge: "DENIED", advice: "restore the merged-away record's household, then merge", steps: ["restore merged-away"] },
                { keep: "DENIED", merge: "NONE", advice: "restore the kept record's household, then merge", steps: ["restore kept"] },
                { keep: "DENIED", merge: "ACTIVE", advice: "deny the merged-away record's household too", steps: ["deny merged-away"] },
                { keep: "DENIED", merge: "ACTIVE", advice: "restore the kept record's household, swap which record is kept", steps: ["restore kept", "swap"] },
                { keep: "DENIED", merge: "ACTIVE", keepLeadsOthers: true, advice: "restore the kept record's household, make another adult a lead", steps: ["restore kept", "add lead", "swap"] },
                { keep: "REVOKED", merge: "DENIED", advice: "restore the merged-away record's household, then, if this person belongs in the kept record's household, assign", steps: ["restore merged-away", "assign"] },
                { keep: "REVOKED", merge: "DENIED", advice: "If not, swap which record is kept", steps: ["restore merged-away", "swap", "assign"] },
                { keep: "DENIED", merge: "REVOKED", advice: "restore the kept record's household, then, if this person belongs in the kept record's household, assign", steps: ["restore kept", "assign"] },
                { keep: "DENIED", merge: "REVOKED", advice: "If not, swap which record is kept", steps: ["restore kept", "swap", "assign"] },
                { keep: "NONE", merge: "REVOKED", advice: "belongs in the kept record's household (NONE), assign", steps: ["assign"] },
                { keep: "ACTIVE", merge: "REVOKED", advice: "belongs in the kept record's household (ACTIVE), assign", steps: ["assign"] },
                { keep: "REVOKED", merge: "NONE", advice: "belongs in the kept record's household (REVOKED), assign", steps: ["assign"] },
                { keep: "REVOKED", merge: "ACTIVE", advice: "To keep REVOKED, revoke the merged-away record's household", steps: ["revoke merged-away"] },
                { keep: "REVOKED", merge: "ACTIVE", advice: "To keep ACTIVE, swap which record is kept, assign", steps: ["swap", "assign"] },
                { keep: "REVOKED", merge: "ACTIVE", keepLeadsOthers: true, advice: "To keep ACTIVE, make another adult a lead", steps: ["add lead", "swap", "assign"] },
            ])("$keep kept, $merge merged away: $steps", async ({ keep, merge, keepLeadsOthers, advice, steps }) => {
                const keepHh = await makeHousehold("Kept Side Household", keep);
                const mergeHh = await makeHousehold("Merged-Away Side Household", merge);
                await fixtureClient.person.update({ where: { id: pKeepId }, data: { householdId: keepHh, isHouseholdLead: true } });
                await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: mergeHh, isHouseholdLead: true } });
                let otherId = 0;
                if (keepLeadsOthers) {
                    otherId = (await fixtureClient.person.create({ data: { name: "Other Adult", email: "other-adult@example.com", isDeclaredAdult: true, householdId: keepHh } })).id;
                    extraPersonIds.push(otherId);
                }

                const refused = await POST(mergeReq(pKeepId, pMergeId));
                expect(refused.status).toBe(400);
                expect((await refused.json()).error).toContain(advice);

                const setStatus = (id: number, change: object) =>
                    householdStatusPOST(request("/api/membership-ops/households", "POST", { householdId: id, reason: "settling a duplicate record", ...change }));
                let kept = { id: pKeepId, householdId: keepHh };
                let mergedAway = { id: pMergeId, householdId: mergeHh };
                const take: Record<Exclude<Step, "swap">, () => Promise<Response>> = {
                    "deny kept": () => setStatus(keepHh, { deny: true }),
                    "deny merged-away": () => setStatus(mergeHh, { deny: true }),
                    "restore kept": () => setStatus(keepHh, { deny: false }),
                    "restore merged-away": () => setStatus(mergeHh, { deny: false }),
                    "revoke merged-away": () => setStatus(mergeHh, { active: false }),
                    "add lead": () => addLeadPOST(request("/api/household/lead", "POST", { personId: otherId })),
                    "assign": () => moveParticipant(
                        request(`/api/membership-ops/people/${mergedAway.id}/household`, "POST", { householdId: kept.householdId }),
                        { params: Promise.resolve({ id: String(mergedAway.id) }) },
                    ),
                };
                for (const step of steps) {
                    if (step === "swap") [kept, mergedAway] = [mergedAway, kept];
                    else expect({ step, status: (await take[step]()).status }).toEqual({ step, status: 200 });
                }

                expect((await POST(mergeReq(kept.id, mergedAway.id))).status).toBe(200);
                await expectMergedAway(mergedAway.id, kept.id);
            });
        });

        it("allows two restricted households at the same status to merge", async () => {
            // Both on fresh households — the fixture's own household holds the board
            // actor, and a household containing a board member cannot be DENIED.
            const keepDenied = await makeHousehold("Keeper Denied Household", "DENIED");
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { householdId: keepDenied, isHouseholdLead: true } });
            const otherDenied = await makeHousehold("Other Denied Household", "DENIED");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: otherDenied, isHouseholdLead: true } });

            // Nothing of value is stranded by a live-empty DENIED household, and the
            // survivor stays denied either way — no restriction changes hands.
            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
        });

        // The archetypal dedupe: createParticipantWithHousehold gives every fresh
        // Google sign-in its own membership-less household and makes them its lead,
        // so the duplicate is NONE and its own sole member.
        it("allows the ordinary dedupe — ACTIVE keeper, duplicate alone in its own membership-less household", async () => {
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: "ACTIVE" } });
            const dupHh = await makeHousehold("Duplicate's Own Household");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: dupHh, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
            await expectMergedAway(pMergeId, pKeepId);
        });

        it("allows the merge when one household has an explicit NONE row and the other has no membership at all", async () => {
            const noneHh = await makeHousehold("Explicit None Household", "NONE");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: noneHh, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
        });

        it("analyze reports the block per direction, so the picker can warn and point at the swap", async () => {
            // A alone in a NONE household, B alone in an ACTIVE one: merging B away
            // strands the membership, merging A away is the ordinary dedupe.
            const activeHh = await makeHousehold("Analyze Active Household", "ACTIVE");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: activeHh, isHouseholdLead: true } });

            const res = await analyzeGET(analyzeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data.membershipBlock.aAsKeeper).toContain("last live member");
            expect(data.membershipBlock.bAsKeeper).toBeNull();

            // Back in one household, neither direction is blocked.
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId, isHouseholdLead: false } });
            const clean = await analyzeGET(analyzeReq(pKeepId, pMergeId));
            expect((await clean.json()).membershipBlock).toEqual({ aAsKeeper: null, bAsKeeper: null });
        });
    });

    // The merge takes the newer lastBackgroundCheck of the two records, so merging is a
    // way to seat a background-check date on a person — with no second actor. Both
    // subjects are checked: the two need not share a household.
    describe("conflict of interest", () => {
        it("403s when the actor shares a household with the kept record", async () => {
            const mergedAwayHh = await makeHousehold("Merged-Away Household");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: mergedAwayHh, isHouseholdLead: true } });
            await fixtureClient.person.update({ where: { id: actorId }, data: { householdId } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(403);
            expect((await res.json()).error).toContain("your own household");

            // Refused before the transaction — nothing moved.
            await expectNotMerged(pMergeId);
            expect((await prisma.person.findUnique({ where: { id: pMergeId } }))?.email).toBe("merge@example.com");
            // Scoped to this merge: an earlier suite's refusal row can carry an actor id that minting has since reissued.
            const refusals = await prisma.auditLog.findMany({
                where: { actorId, tableName: "SelfGrantRefusal", newData: { path: ["attempted", "keepId"], equals: pKeepId } },
            });
            expect(refusals.map((r) => r.affectedEntityId)).toEqual([pKeepId]);
        });

        it("403s when the actor shares a household with the merged-away record only", async () => {
            const keeperHh = await makeHousehold("Keeper Household");
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { householdId: keeperHh, isHouseholdLead: true } });
            await fixtureClient.person.update({ where: { id: actorId }, data: { householdId } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(403);
            await expectNotMerged(pMergeId);
        });

        it("403s a sysadmin too — no role bypasses the rule", async () => {
            await fixtureClient.person.update({ where: { id: actorId }, data: { householdId } });
            mockGetServerSession.mockResolvedValue({
                user: { id: actorId, email: "actor@example.com", isSysadmin: true, isBoardMember: true }
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(403);
            await expectNotMerged(pMergeId);
        });

        it("403s an actor who resolves to nobody before anything moves (fail closed)", async () => {
            mockGetServerSession.mockResolvedValue({
                user: { id: actorId + 1_000_000, email: "ghost@example.com", isBoardMember: true }
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(403);
            await expectNotMerged(pMergeId);
        });

        it("allows the merge when the actor is outside both households", async () => {
            const mergedAwayHh = await makeHousehold("Unrelated Household");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: mergedAwayHh, isHouseholdLead: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
            await expectMergedAway(pMergeId, pKeepId);
        });
    });

    // Board ruling B1/B2, 2026-10-27; trusted list per owner decision 2026-10-27.
    describe("a trusted person's sign-in email", () => {
        const stillLive = async (id: number) => (await prisma.person.findUnique({ where: { id }, select: { id: true } })) !== null;

        it("refuses a sysadmin when the merged-away record is trusted, reason or not", async () => {
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });
            mockGetServerSession.mockResolvedValue({ user: { id: actorId, email: "actor@example.com", isSysadmin: true, isBoardMember: false } });
            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(403);
            expect(await stillLive(pMergeId)).toBe(true);
        });

        it("refuses a board member with no reason", async () => {
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });
            expect((await POST(mergeReq(pKeepId, pMergeId, undefined, "  "))).status).toBe(400);
            expect(await stillLive(pMergeId)).toBe(true);
        });

        it("refuses when a trusted keeper would take the other side's identity without a reason", async () => {
            await prisma.personRole.create({ data: { personId: pKeepId, role: "KEYHOLDER" } });
            expect((await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }, ""))).status).toBe(400);
            expect(await stillLive(pMergeId)).toBe(true);
        });

        describe("when the merged-away record has a linked sign-in account", () => {
            beforeEach(async () => {
                await prisma.personRole.create({ data: { personId: pKeepId, role: "KEYHOLDER" } });
                await prisma.account.create({ data: { userId: pMergeId, type: "oauth", provider: "google", providerAccountId: `trusted-keeper-${pMergeId}` } });
            });

            it("refuses a sysadmin moving it onto a trusted keeper", async () => {
                mockGetServerSession.mockResolvedValue({ user: { id: actorId, email: "actor@example.com", isSysadmin: true, isBoardMember: false } });
                expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(403);
                expect(await stillLive(pMergeId)).toBe(true);
            });

            it("refuses a board member with no reason", async () => {
                expect((await POST(mergeReq(pKeepId, pMergeId, undefined, ""))).status).toBe(400);
                expect(await stillLive(pMergeId)).toBe(true);
            });

            it("lets a board member move it with a reason", async () => {
                expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
                expect(await prisma.account.count({ where: { userId: pKeepId } })).toBe(2);
            });
        });

        it("lets a trusted keeper keep their identity with no reason", async () => {
            await prisma.personRole.create({ data: { personId: pKeepId, role: "KEYHOLDER" } });
            expect((await POST(mergeReq(pKeepId, pMergeId, undefined, ""))).status).toBe(200);
        });

        it("lets a board member do it with a reason, and the record keeps the reason", async () => {
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });
            expect((await POST(mergeReq(pKeepId, pMergeId, undefined, "Same person"))).status).toBe(200);
            const audit = await prisma.auditLog.findFirst({ where: { tableName: "Person", action: "DELETE", secondaryAffectedEntity: pMergeId } });
            expect((audit?.newData as { emailChangeReason?: string }).emailChangeReason).toBe("Same person");
        });
    });

    it("400s on self-merge", async () => {
        const res = await POST(mergeReq(pKeepId, pKeepId));
        expect(res.status).toBe(400);
        const data = await res.json();
        expect(data.error).toBe("Invalid participant IDs provided.");
    });

    it("404s when either id names nobody, on the merge and on analyze, and leaves the other record alone", async () => {
        const nobody = 2_000_000_000;
        for (const [keepId, mergeId] of [[pKeepId, nobody], [nobody, pMergeId]]) {
            expect((await POST(mergeReq(keepId, mergeId))).status).toBe(404);
            expect((await analyzeGET(analyzeReq(keepId, mergeId))).status).toBe(404);
        }
        expect((await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } })).email).toBe("keep@example.com");
        await expectNotMerged(pMergeId);
    });

    it("409s on double-merge / merging a merged-away record, both directions, and on analyze", async () => {
        const res1 = await POST(mergeReq(pKeepId, pMergeId));
        expect(res1.status).toBe(200);

        // Third participant to attempt merging with the now merged-away pMergeId.
        const third = await fixtureClient.person.create({ data: { name: "Third", householdId } });
        extraPersonIds.push(third.id);

        const asMergeId = await POST(mergeReq(third.id, pMergeId));
        expect(asMergeId.status).toBe(409);

        const asKeepId = await POST(mergeReq(pMergeId, third.id));
        expect(asKeepId.status).toBe(409);

        const analyzeRes = await analyzeGET(analyzeReq(pMergeId, third.id));
        expect(analyzeRes.status).toBe(409);
    });

    it("analyze projects only what the merge picker reads — no raw Person/Household rows", async () => {
        // The fixture must actually SET the sensitive fields, or the negative
        // assertions below pass vacuously and pin nothing.
        await prisma.household.update({
            where: { id: householdId },
            data: { line1: "1 Secret Ln" }
        });
        await prisma.person.update({
            where: { id: pKeepId },
            data: { allergies: "peanuts", googleId: "google-keep-1", dateOfBirth: new Date("2001-02-03") }
        });
        await prisma.person.update({
            where: { id: pMergeId },
            data: { allergies: "latex", googleId: "google-merge-2", dateOfBirth: new Date("2002-03-04") }
        });
        await prisma.visit.create({ data: { personId: pKeepId, arrivedAt: new Date() } });

        const res = await analyzeGET(analyzeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        const { participants } = await res.json();
        const hit = participants[0];
        expect(hit.id).toBe(pKeepId);

        // Stripped: nothing on this screen reads any of these.
        expect(hit.allergies).toBeUndefined();
        expect(hit.notificationSettings).toBeUndefined();
        expect(hit.lastBackgroundCheck).toBeUndefined();
        expect(hit.household.line1).toBeUndefined();
        const member = hit.household.householdMembers.find((m: { id: number }) => m.id === pMergeId);
        expect(member.googleId).toBeUndefined();
        expect(member.dateOfBirth).toBeUndefined();
        expect(member.email).toBeUndefined();
        expect(member.allergies).toBeUndefined();

        // Surviving: the conflict picker's inputs and the keep/merge score.
        expect(hit.googleId).toBe("google-keep-1");
        expect(hit.dateOfBirth).toBeTruthy();
        expect(hit.name).toBe("Keep User");
        expect(hit.email).toBe("keep@example.com");
        expect(member).toHaveProperty("isHouseholdLead");
        expect(member.name).toBe("Merge User");
        expect(hit.household.name).toBe("Merge Test Household");
        expect(hit._count.visits).toBe(1);
        expect(hit._count.programParticipants).toBe(0);
    });

    // Analyze reports collisions up front so the UI can warn before the operator commits.
    it("analyze returns collisions for decision-bearing overlaps", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Collision Analysis Program") } });
        createdProgramId = program.id;
        const tool = await prisma.tool.create({ data: toolNameFields("Collision Analysis Tool") });
        createdToolId = tool.id;

        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pKeepId } });
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pMergeId } });
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pKeepId, level: "BASIC" } });
        await prisma.toolStatus.create({ data: { toolId: tool.id, personId: pMergeId, level: "CERTIFIED" } });

        const res = await analyzeGET(analyzeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        const data = await res.json();
        const types = (data.collisions as { type: string }[]).map(c => c.type).sort();
        expect(types).toEqual(['programParticipant', 'toolStatus']);
        expect(data.collisions[0].message).toBeTruthy();
    });

    it("analyze warns of a shared upcoming RSVP and two open visits, and not of a shared past RSVP the merge dedupes", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("RSVP Analysis Program") } });
        createdProgramId = program.id;
        const HOUR = 3600000;
        const eventAt = (name: string, start: number) =>
            prisma.event.create({ data: { programId: program.id, name, startAt: new Date(start), endAt: new Date(start + HOUR) } });
        const upcoming = await eventAt("Upcoming Analysis Event", Date.now() + 24 * HOUR);
        createdEventId = upcoming.id;
        const past = await eventAt("Past Analysis Event", Date.now() - 24 * HOUR);
        try {
            for (const personId of [pKeepId, pMergeId]) {
                await prisma.rSVP.create({ data: { eventId: upcoming.id, personId, status: "ATTENDING" } });
                await prisma.rSVP.create({ data: { eventId: past.id, personId, status: "ATTENDING" } });
                await prisma.visit.create({ data: { personId, arrivedAt: new Date() } });
            }

            const { collisions } = await (await analyzeGET(analyzeReq(pKeepId, pMergeId))).json();
            expect(collisions).toEqual([
                { type: "rsvp", message: expect.stringContaining("Upcoming Analysis Event") },
                { type: "openVisit", message: expect.any(String) },
            ]);
        } finally {
            await prisma.rSVP.deleteMany({ where: { eventId: past.id } });
            await prisma.event.delete({ where: { id: past.id } });
        }
    });

    it("concurrent double-merge: exactly one wins the row lock, the other 409s and rolls back", async () => {
        const keep2 = await fixtureClient.person.create({ data: { name: "Keep Two", householdId } });
        extraPersonIds.push(keep2.id);

        const [resA, resB] = await Promise.all([
            POST(mergeReq(pKeepId, pMergeId)),
            POST(mergeReq(keep2.id, pMergeId)),
        ]);

        const statuses = [resA.status, resB.status].sort();
        expect(statuses).toEqual([200, 409]);

        const winnerId = resA.status === 200 ? pKeepId : keep2.id;
        await expectMergedAway(pMergeId, winnerId);
        expect(await prisma.personMerge.count({ where: { fromId: pMergeId } })).toBe(1);
    });

    // A→B and B→A at once: both lock the pair in id order, so neither deadlocks and one wins.
    it("concurrent opposite-direction merges of one pair: exactly one wins, the other 409s", async () => {
        const [resA, resB] = await Promise.all([
            POST(mergeReq(pKeepId, pMergeId)),
            POST(mergeReq(pMergeId, pKeepId)),
        ]);

        expect([resA.status, resB.status].sort()).toEqual([200, 409]);
        const [winner, loser] = resA.status === 200 ? [pKeepId, pMergeId] : [pMergeId, pKeepId];
        await expectMergedAway(loser, winner);
        expect(await prisma.personMerge.count({ where: { fromId: winner } })).toBe(0);
    });

    it("merge chain A→B→C: provenance and moved rows both follow to the terminal record", async () => {
        const c = await fixtureClient.person.create({ data: { name: "Terminal C", householdId } });
        extraPersonIds.push(c.id);

        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 86400000), departedAt: new Date(Date.now() - 80000000) } });

        // A (pMergeId) merges into B (pKeepId).
        const res1 = await POST(mergeReq(pKeepId, pMergeId));
        expect(res1.status).toBe(200);

        // B (pKeepId) merges into C.
        const res2 = await POST(mergeReq(c.id, pKeepId));
        expect(res2.status).toBe(200);

        // Both archive rows name the terminal record: the second merge repoints the first's.
        await expectMergedAway(pMergeId, c.id);
        await expectMergedAway(pKeepId, c.id);

        // A's visit moved to B on the first merge, then on to C on the second.
        const visitsOnC = await prisma.visit.findMany({ where: { personId: c.id } });
        expect(visitsOnC.length).toBe(1);
        expect(await prisma.visit.count({ where: { personId: pMergeId } })).toBe(0);
        expect(await prisma.visit.count({ where: { personId: pKeepId } })).toBe(0);
    });

    describe("fieldChoices validation", () => {
        it("400s on an unknown field key", async () => {
            const res = await POST(mergeReq(pKeepId, pMergeId, { notAField: "keep" }));
            expect(res.status).toBe(400);
        });

        it("400s on an invalid choice value", async () => {
            const res = await POST(mergeReq(pKeepId, pMergeId, { phone: "x" }));
            expect(res.status).toBe(400);
        });

        it("400s when a true conflict has no choice", async () => {
            // name differs and is non-null on both sides ("Keep User" vs "Merge User").
            const res = await POST(mergeReq(pKeepId, pMergeId, {}));
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("name");
        });

        it("identity 'merge' adopts the merged-away record's email with no P2002 (clear-first ordering proven)", async () => {
            const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }));
            expect(res.status).toBe(200);
            const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
            expect(kept?.email).toBe("merge@example.com");
        });

        it("identity 'keep' leaves the keeper's value", async () => {
            const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "keep" }));
            expect(res.status).toBe(200);
            const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
            expect(kept?.email).toBe("keep@example.com");
            expect(kept?.name).toBe("Keep User");
        });
    });

    // The login identity (email+googleId+emailVerified) resolves as ONE
    // unit, so a merge can never strand it: picking either side keeps a whole,
    // self-consistent identity. This proves it on the most adversarial shape — both
    // sides carry a full email+googleId, and `identity: "merge"` adopts the merge side
    // wholesale rather than splicing keeper-email onto merge-googleId.
    it("does not strand the login identity on a full email+googleId conflict", async () => {
        await prisma.person.update({ where: { id: pKeepId }, data: { googleId: "g-keep" } });
        await prisma.person.update({ where: { id: pMergeId }, data: { googleId: "g-merge" } });
        const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }));
        expect(res.status).toBe(200);
        const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
        expect(kept?.email).toBe("merge@example.com");
        expect(kept?.googleId).toBe("g-merge");
    });

    // Email/googleId/emailVerified resolve together, never split.
    describe("login identity resolves as one unit", () => {
        it("both sides Google, identity 'merge': keeper takes merge's email+googleId+emailVerified together, no cross-side split", async () => {
            const keepVerified = new Date("2026-01-01");
            const mergeVerified = new Date("2026-05-05");
            await prisma.person.update({ where: { id: pKeepId }, data: { googleId: "g-keep", emailVerified: keepVerified } });
            await prisma.person.update({ where: { id: pMergeId }, data: { googleId: "g-merge", emailVerified: mergeVerified } });

            const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }));
            expect(res.status).toBe(200);

            const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
            // Every identity field came from the merge side — no field left over from the keeper.
            expect(kept?.email).toBe("merge@example.com");
            expect(kept?.googleId).toBe("g-merge");
            expect(kept?.emailVerified?.getTime()).toBe(mergeVerified.getTime());
            // The stale keeper stamp must NOT ride along on the swapped-in address.
            expect(kept?.emailVerified?.getTime()).not.toBe(keepVerified.getTime());

            await expectMergedAway(pMergeId, pKeepId);
        });

        it("magic-link keeper (email, no googleId) + Google merge, identity 'merge': all three move as a unit", async () => {
            const mergeVerified = new Date("2026-06-06");
            // keeper: magic-link/imported — email + emailVerified, NO googleId.
            await prisma.person.update({ where: { id: pKeepId }, data: { googleId: null, emailVerified: new Date("2026-02-02") } });
            await prisma.person.update({ where: { id: pMergeId }, data: { googleId: "g-merge", emailVerified: mergeVerified } });

            const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep", identity: "merge" }));
            expect(res.status).toBe(200);

            const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
            expect(kept?.email).toBe("merge@example.com");
            expect(kept?.googleId).toBe("g-merge");
            expect(kept?.emailVerified?.getTime()).toBe(mergeVerified.getTime());
        });

        it("one-sided: empty keeper auto-adopts the merge side's email+googleId+emailVerified as a unit", async () => {
            const mergeVerified = new Date("2026-07-07");
            await prisma.person.update({ where: { id: pKeepId }, data: { email: null, googleId: null, emailVerified: null } });
            await prisma.person.update({ where: { id: pMergeId }, data: { googleId: "g-merge", emailVerified: mergeVerified } });

            // No identity choice needed (keeper has none); name is still a conflict.
            const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep" }));
            expect(res.status).toBe(200);

            const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
            expect(kept?.email).toBe("merge@example.com");
            expect(kept?.googleId).toBe("g-merge");
            expect(kept?.emailVerified?.getTime()).toBe(mergeVerified.getTime());
        });

        it("400s when both sides have a login identity but fieldChoices.identity is missing", async () => {
            // Base fixture: keeper and merge both have an email — an unavoidable identity conflict.
            const res = await POST(mergeReq(pKeepId, pMergeId, { name: "keep" }));
            expect(res.status).toBe(400);
            const data = await res.json();
            expect(data.error).toContain("identity");
        });
    });

    it("auto-picks the newer lastBackgroundCheck/lastWaiverSign date (merge side newer)", async () => {
        const older = new Date("2026-01-01");
        const newer = new Date("2026-06-01");
        await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: older, name: "Keep User" } });
        await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: newer, name: "Keep User" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
        expect(kept?.lastBackgroundCheck?.getTime()).toBe(newer.getTime());
    });

    it("auto-picks the newer lastBackgroundCheck/lastWaiverSign date (keep side newer)", async () => {
        const older = new Date("2026-01-01");
        const newer = new Date("2026-06-01");
        await prisma.person.update({ where: { id: pKeepId }, data: { lastWaiverSign: newer, name: "Keep User" } });
        await prisma.person.update({ where: { id: pMergeId }, data: { lastWaiverSign: older, name: "Keep User" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
        expect(kept?.lastWaiverSign?.getTime()).toBe(newer.getTime());
    });

    describe("a write that commits between the plan and the merge transaction", () => {
        /** POST the merge, committing `write` after the plan is built and before the transaction opens. */
        async function mergeAround(write: () => Promise<unknown>, fieldChoices?: Record<string, string>): Promise<Response> {
            const realTransaction = prisma.$transaction.bind(prisma) as (fn: (tx: TxClient) => Promise<unknown>) => Promise<unknown>;
            const spy = jest.spyOn(prisma, "$transaction").mockImplementationOnce((async (fn: (tx: TxClient) => Promise<unknown>) => {
                await write();
                return realTransaction(fn);
            }) as unknown as typeof prisma.$transaction);
            try {
                return await POST(mergeReq(pKeepId, pMergeId, fieldChoices));
            } finally {
                spy.mockRestore();
            }
        }

        const OLD = new Date("2024-01-01");
        const PLANNED = new Date("2025-06-01");
        const CLEARED = new Date("2026-11-01");
        const stamp = (field: "lastBackgroundCheck" | "lastWaiverSign", at: Date): Partial<Record<typeof field, Date>> => ({ [field]: at });

        it.each(["lastBackgroundCheck", "lastWaiverSign"] as const)("does not move the keeper's %s backwards", async (field) => {
            await fixtureClient.person.update({ where: { id: pKeepId }, data: stamp(field, OLD) });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: stamp(field, PLANNED) });

            const res = await mergeAround(() => fixtureClient.person.update({ where: { id: pKeepId }, data: stamp(field, CLEARED) }));

            expect(res.status).toBe(200);
            const kept = await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } });
            expect(kept[field]?.getTime()).toBe(CLEARED.getTime());
        });

        it.each(["lastBackgroundCheck", "lastWaiverSign"] as const)("carries a newer %s that landed on the merged-away record", async (field) => {
            await fixtureClient.person.update({ where: { id: pKeepId }, data: stamp(field, PLANNED) });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: stamp(field, OLD) });

            const res = await mergeAround(() => fixtureClient.person.update({ where: { id: pMergeId }, data: stamp(field, CLEARED) }));

            expect(res.status).toBe(200);
            const kept = await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } });
            expect(kept[field]?.getTime()).toBe(CLEARED.getTime());
        });

        it("audits the keeper as the merge found it, not as the plan read it", async () => {
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: OLD } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: PLANNED } });

            await mergeAround(() => fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: CLEARED } }));

            const audit = await prisma.auditLog.findFirstOrThrow({ where: { tableName: "Person", action: "DELETE", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
            expect(audit.oldData).toMatchObject({ keeper: { lastBackgroundCheck: CLEARED.toISOString() } });
        });

        it("refuses and rolls back when the write creates a conflict the admin never decided", async () => {
            // The fixture's keeper has no phone, so the plan backfills the merged-away one with no choice.
            const res = await mergeAround(() => prisma.person.update({ where: { id: pKeepId }, data: { phone: "555-000-1111" } }));

            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain("changed while merging");
            expect((await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } })).phone).toBe("555-000-1111");
            await expectNotMerged(pMergeId);
        });

        it("applies the admin's choice of side to the side's live value", async () => {
            const res = await mergeAround(
                () => prisma.person.update({ where: { id: pMergeId }, data: { name: "Merge User Renamed" } }),
                { name: "merge", identity: "keep" },
            );

            expect(res.status).toBe(200);
            expect((await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } })).name).toBe("Merge User Renamed");
        });
    });

    it("single-sided auto-backfill: keeper null, merged-away record set -> keeper backfilled", async () => {
        // A null-name Person is unrepresentable, so a set keeper name must survive;
        // the five nullable fields prove the null-backfill behavior.
        const kA = await fixtureClient.person.create({ data: { name: "Keeper Name", phone: null, dateOfBirth: null, image: null, googleId: null, email: null, householdId } });
        const kB = await fixtureClient.person.create({
            data: {
                name: "Backfill Source", phone: "555-0100", dateOfBirth: new Date("1990-01-01"),
                image: "https://example.com/a.png", googleId: "g-backfill", email: "backfill@example.com", householdId,
            }
        });
        extraPersonIds.push(kA.id, kB.id);

        const res = await POST(mergeReq(kA.id, kB.id));
        expect(res.status).toBe(200);
        const kept = await prisma.person.findUnique({ where: { id: kA.id } });
        expect(kept?.name).toBe("Keeper Name");
        expect(kept?.phone).toBe("555-0100");
        expect(kept?.dateOfBirth?.toISOString()).toBe(new Date("1990-01-01").toISOString());
        expect(kept?.image).toBe("https://example.com/a.png");
        expect(kept?.googleId).toBe("g-backfill");
        expect(kept?.email).toBe("backfill@example.com");
    });

    it("zero-rows-deleted invariant across every join table + moved relation", async () => {
        const program = await prisma.program.create({ data: { appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Invariant Program"), leadMentorId: pMergeId } });
        createdProgramId = program.id;
        const corp = await prisma.corporation.create({ data: {} });
        createdCorporationId = corp.id;
        const process = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: await makeHousehold("Requesting Household") } });
        createdProcessIds.push(process.id);
        const bgProcess = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), subjectPersonId: pMergeId } });
        createdProcessIds.push(bgProcess.id);

        await prisma.account.create({ data: { userId: pMergeId, type: "oauth", provider: "google", providerAccountId: "acct-invariant-1" } });
        await prisma.session.create({ data: { userId: pMergeId, sessionToken: "sess-invariant-1", expires: new Date(Date.now() + 86400000) } });
        await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: pMergeId, result: "APPROVE" } });
        await prisma.corporationLead.create({ data: { corporationId: corp.id, personId: pMergeId } });
        await prisma.corporationMember.create({ data: { corporationId: corp.id, personId: pMergeId } });
        await prisma.trustedAdult.create({
            data: { householdId, trustedAdultPersonId: pMergeId, trustedAdultName: "Adult A", trustedAdultPhone: "555-0111", disclosedById: actorId, familyContext: "context" }
        });
        await prisma.trustedAdult.create({
            data: { householdId, trustedAdultName: "Adult B", trustedAdultPhone: "555-0112", disclosedById: pMergeId, familyContext: "context" }
        });
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 3600000), departedAt: new Date() } });

        // Session is deliberately excluded from this invariant: it's the one
        // relation the merge deletes rather than moves (see route.ts step 5) —
        // asserted separately below.
        const countAll = async () => ({
            account: await prisma.account.count({ where: { userId: { in: [pKeepId, pMergeId] } } }),
            bgAttestation: await prisma.backgroundCheckAttestation.count({ where: { reviewerId: { in: [pKeepId, pMergeId] } } }),
            corporationLead: await prisma.corporationLead.count({ where: { personId: { in: [pKeepId, pMergeId] } } }),
            corporationMember: await prisma.corporationMember.count({ where: { personId: { in: [pKeepId, pMergeId] } } }),
            orgMembershipProcess: await prisma.orgMembershipProcess.count({ where: { subjectPersonId: { in: [pKeepId, pMergeId] } } }),
            program: await prisma.program.count({ where: { leadMentorId: { in: [pKeepId, pMergeId] } } }),
            trustedAdult: await prisma.trustedAdult.count({ where: { OR: [{ trustedAdultPersonId: { in: [pKeepId, pMergeId] } }, { disclosedById: { in: [pKeepId, pMergeId] } }] } }),
            visit: await prisma.visit.count({ where: { personId: { in: [pKeepId, pMergeId] } } }),
        });

        const before = await countAll();
        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);
        const after = await countAll();

        expect(after).toEqual(before);

        // Sessions are the deliberate exception: deleted, not moved — no reason to
        // inherit a login session, and forcing re-login is smaller and safer.
        expect(await prisma.session.count({ where: { userId: { in: [pKeepId, pMergeId] } } })).toBe(0);
    });

    // Unrepointed, a relation's fact stays on a record the app treats as nonexistent,
    // and the RESTRICT and CASCADE ones make the Person delete impossible or silently
    // destructive.
    describe("repoints every Person relation (2b-0)", () => {
        /** Audit tallies for the merge just run. */
        const movedTallies = async () => {
            const log = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
            return (log?.newData as { moved: Record<string, unknown> }).moved;
        };

        // RESTRICT: this row is what makes `DELETE FROM "Person"` fail for essentially
        // every real merged-away record.
        it("moves RawBadgeLog scans to the survivor", async () => {
            await prisma.rawBadgeLog.create({ data: { personId: pMergeId, location: "front-desk" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect(await prisma.rawBadgeLog.count({ where: { personId: pMergeId } })).toBe(0);
            expect((await prisma.rawBadgeLog.findFirst({ where: { personId: pKeepId } }))?.location).toBe("front-desk");
            expect(await movedTallies()).toMatchObject({ rawBadgeLogs: 1 });
        });

        // SET NULL: left behind, the agreement would name nobody as its signer.
        it("moves the agreement signer (OrgMembershipProcess.zohoSignerPersonId)", async () => {
            const process = await fixtureClient.orgMembershipProcess.create({
                data: { kind: "PERSON_AGREEMENT", subjectPersonId: actorId, membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('PERSON_AGREEMENT', 'ACTIVE'), zohoSignerPersonId: pMergeId, contractSignedAt: new Date() },
            });
            createdProcessIds.push(process.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.orgMembershipProcess.findUnique({ where: { id: process.id } }))?.zohoSignerPersonId).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ zohoSigners: 1 });
        });

        it("moves the attendance confirmation (Event.attendanceConfirmedById)", async () => {
            const event = await prisma.event.create({
                data: {
                    name: "Confirmed Event", startAt: new Date(Date.now() - 86400000), endAt: new Date(Date.now() - 82800000),
                    attendanceConfirmedById: pMergeId, attendanceConfirmedAt: new Date(),
                },
            });
            createdEventId = event.id;

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.event.findUnique({ where: { id: event.id } }))?.attendanceConfirmedById).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ attendanceConfirmations: 1 });
        });

        it("moves who recorded and refunded a membership payment, and who asked for and decided a plan request", async () => {
            const process = await fixtureClient.orgMembershipProcess.create({
                data: { kind: "PERSON_AGREEMENT", subjectPersonId: actorId, membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('PERSON_AGREEMENT', 'ACTIVE'), contractSignedAt: new Date() },
            });
            createdProcessIds.push(process.id);
            const request = await prisma.paymentPlanRequest.create({
                data: { processId: process.id, year: TEST_MEMBERSHIP_YEAR, requestedById: pMergeId, requestedAt: new Date(), outcome: "REFUSED", decidedById: pMergeId, decidedAt: new Date() },
            });
            const payment = await prisma.membershipPayment.create({
                data: { processId: process.id, kind: "BOARD_GRANT", paying: true, recordedById: pMergeId, refundedById: pMergeId, refundedAt: new Date(), refundSource: "BOARD" },
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect(await prisma.paymentPlanRequest.findUnique({ where: { id: request.id } })).toMatchObject({ requestedById: pKeepId, decidedById: pKeepId });
            expect(await prisma.membershipPayment.findUnique({ where: { id: payment.id } })).toMatchObject({ recordedById: pKeepId, refundedById: pKeepId });
        });

        it("moves the facility close's closer (FacilityClose.closedById)", async () => {
            const close = await prisma.facilityClose.create({ data: { closedAt: new Date(), closedById: pMergeId, via: "KIOSK" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.facilityClose.findUnique({ where: { id: close.id } }))?.closedById).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ facilityCloses: 1 });
            await prisma.facilityClose.delete({ where: { id: close.id } });
        });

        it("moves the agreement version's adopter (AgreementDocumentVersion.adoptedById)", async () => {
            const adopted = await prisma.agreementDocumentVersion.create({
                data: {
                    document: "MEMBERSHIP", version: 900000 + pMergeId, s3Key: `agreements/membership/merge-test-${pMergeId}.pdf`,
                    sha256: "0".repeat(64), byteSize: 1, pageCount: 1, minimumVersion: 1, adoptedById: pMergeId,
                },
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.agreementDocumentVersion.findUnique({ where: { id: adopted.id } }))?.adoptedById).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ agreementAdoptions: 1 });
            await prisma.agreementDocumentVersion.delete({ where: { id: adopted.id } });
        });

        it("moves the agreement minimum's changer (AgreementMinimumChange.changedById)", async () => {
            const change = await prisma.agreementMinimumChange.create({
                data: { document: "MEMBERSHIP", minimumVersion: 1, changedById: pMergeId },
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.agreementMinimumChange.findUnique({ where: { id: change.id } }))?.changedById).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ agreementMinimumChanges: 1 });
            await prisma.agreementMinimumChange.delete({ where: { id: change.id } });
        });

        it("moves the trusted-adult board decision (TrustedAdultReview.decidedById)", async () => {
            const adult = await prisma.trustedAdult.create({
                data: { householdId, trustedAdultName: "Grandma", trustedAdultPhone: "555-0199", disclosedById: actorId, familyContext: "context" },
            });
            const review = await prisma.trustedAdultReview.create({
                data: { trustedAdultId: adult.id, householdId, kind: "INITIAL", decidedById: pMergeId },
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.trustedAdultReview.findUnique({ where: { id: review.id } }))?.decidedById).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ trustedAdultDecisions: 1 });
        });

        // CASCADE: a role left on the merged-away record is a security grant its delete
        // would take with it, with no audit row.
        it("moves a PersonRole the survivor lacks, dedupes one it already holds, and loses none silently", async () => {
            await prisma.personRole.create({ data: { personId: pKeepId, role: "BOARD" } });
            await prisma.personRole.create({ data: { personId: pMergeId, role: "BOARD" } });
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const surviving = await prisma.personRole.findMany({ where: { personId: { in: [pKeepId, pMergeId] } }, select: { personId: true, role: true } });
            expect(surviving.map(r => `${r.personId}:${r.role}`).sort()).toEqual([`${pKeepId}:BOARD`, `${pKeepId}:KEYHOLDER`]);
            // The dropped row is the duplicate grant, and the audit says so — the
            // KEYHOLDER grant is not quietly gone.
            expect(await movedTallies()).toMatchObject({ roles: { migrated: 1, deduped: 1 } });
        });

        // Ordering pin: the granter sweep runs AFTER the holder pass, so the stamp on
        // the row the dedupe just deleted is not counted as moved. Sweep-first would
        // report roleGrants: 1 for a row that no longer exists.
        it("does not count a granter stamp on a role row the dedupe deleted", async () => {
            await prisma.personRole.create({ data: { personId: pKeepId, role: "BOARD" } });
            await prisma.personRole.create({ data: { personId: pMergeId, role: "BOARD", grantedById: pMergeId } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect(await movedTallies()).toMatchObject({ roles: { migrated: 0, deduped: 1 }, roleGrants: 0 });
        });

        // Moving PersonRole rows directly bypasses applyRoleFlag (lib/roles.ts),
        // which is what normally dual-writes Person's legacy boolean mirrors. A
        // migrated BG_REVIEWER whose mirror stayed false could not attest
        // (canReviewBackgroundChecks reads the mirror) and dropped out of the
        // reviewer notification list.
        it("syncs Person's role mirrors on a migrated role, and deletes the merged-away row", async () => {
            await prisma.personRole.create({ data: { personId: pMergeId, role: "BG_REVIEWER" } });
            await prisma.person.update({ where: { id: pMergeId }, data: { isBackgroundCheckReviewer: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const kept = await prisma.person.findUnique({ where: { id: pKeepId } });
            expect(kept?.isBackgroundCheckReviewer).toBe(true);
            // End-to-end: the single predicate the API gate, the review service and
            // the UI all read (review.ts).
            expect(canReviewBackgroundChecks(kept!)).toBe(true);
            await expectMergedAway(pMergeId, pKeepId);
        });

        it("leaves the survivor's mirror set when the role is deduped", async () => {
            for (const personId of [pKeepId, pMergeId]) {
                await prisma.personRole.create({ data: { personId, role: "KEYHOLDER" } });
                await prisma.person.update({ where: { id: personId }, data: { isKeyholder: true } });
            }

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.person.findUnique({ where: { id: pKeepId } }))?.isKeyholder).toBe(true);
            await expectMergedAway(pMergeId, pKeepId);
        });

        // Written from the survivor's whole FINAL role set rather than patched per
        // migrated row, so a mirror an earlier merge already left stale is repaired —
        // in BOTH directions. The demote case is the one that matters for security: a
        // mirror reading true with no row behind it is retained privilege.
        it("heals a survivor mirror that had already drifted from its PersonRole rows (promote)", async () => {
            await prisma.personRole.create({ data: { personId: pKeepId, role: "BOARD" } });
            await prisma.person.update({ where: { id: pKeepId }, data: { isBoardMember: false } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.person.findUnique({ where: { id: pKeepId } }))?.isBoardMember).toBe(true);
        });

        // The lost-update race the in-transaction re-read exists to close: the
        // mirror write asserts all four flags at once, so sourcing it from the
        // pre-tx snapshot would re-assert a role revoked in the window as `true`
        // with no row behind it. Simulated by patching the snapshot itself — a
        // role the pre-tx read saw and the transaction cannot find is exactly what
        // a concurrent revoke leaves behind.
        it("does not re-assert a role revoked between the pre-tx read and the transaction", async () => {
            const realFindUnique = prisma.person.findUnique.bind(prisma.person) as unknown as (args: unknown) => Promise<Record<string, unknown> | null>;
            const spy = jest.spyOn(prisma.person, "findUnique").mockImplementation((async (args: unknown) => {
                const row = await realFindUnique(args);
                // Only the keeper's snapshot, and only when roles were requested.
                if (row && row.id === pKeepId && Array.isArray(row.roles)) {
                    (row.roles as { personId: number; role: string }[]).push({ personId: pKeepId, role: "SYSADMIN" });
                }
                return row;
            }) as unknown as typeof prisma.person.findUnique);

            try {
                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(200);
            } finally {
                spy.mockRestore();
            }

            // No SYSADMIN row was ever created, so the mirror must not claim one.
            expect(await prisma.personRole.count({ where: { personId: pKeepId, role: "SYSADMIN" } })).toBe(0);
            expect((await prisma.person.findUnique({ where: { id: pKeepId } }))?.isSysadmin).toBe(false);
        });

        it("heals a survivor mirror left true with no PersonRole row behind it (demote)", async () => {
            await prisma.person.update({ where: { id: pKeepId }, data: { isKeyholder: true } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.person.findUnique({ where: { id: pKeepId } }))?.isKeyholder).toBe(false);
        });

        it("moves the PersonRole granter stamp (grantedById)", async () => {
            await prisma.personRole.create({ data: { personId: actorId, role: "KEYHOLDER", grantedById: pMergeId } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const granted = await prisma.personRole.findUnique({ where: { personId_role: { personId: actorId, role: "KEYHOLDER" } } });
            expect(granted?.grantedById).toBe(pKeepId);
            expect(await movedTallies()).toMatchObject({ roleGrants: 1 });
        });

        it("writes a PersonRole audit row for each role it moves", async () => {
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const rows = await prisma.auditLog.findMany({
                where: { tableName: "PersonRole", actorId, affectedEntityId: { in: [pKeepId, pMergeId] } },
                select: { affectedEntityId: true, oldData: true, newData: true },
            });
            expect(rows).toHaveLength(2);
            expect(rows).toEqual(expect.arrayContaining([
                { affectedEntityId: pKeepId, oldData: { isKeyholder: false }, newData: { isKeyholder: true } },
                { affectedEntityId: pMergeId, oldData: { isKeyholder: true }, newData: { isKeyholder: false } },
            ]));
        });

        it("keeps the original grant metadata on a moved role", async () => {
            const grantedAt = new Date("2024-02-03T04:05:06Z");
            await prisma.personRole.create({ data: { personId: pMergeId, role: "KEYHOLDER", grantedById: actorId, grantedAt } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const row = await prisma.personRole.findUnique({ where: { personId_role: { personId: pKeepId, role: "KEYHOLDER" } } });
            expect(row?.grantedById).toBe(actorId);
            expect(row?.grantedAt.toISOString()).toBe(grantedAt.toISOString());
        });

        // Moving BOARD revokes it from the merged-away record, which only a board
        // member may do: refused before anything is written.
        it("refuses a sysadmin who is not on the board when the merged-away record holds BOARD", async () => {
            await prisma.personRole.create({ data: { personId: pMergeId, role: "BOARD" } });
            mockGetServerSession.mockResolvedValue({
                user: { id: actorId, email: "actor@example.com", isSysadmin: true, isBoardMember: false },
            });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(403);

            await expectNotMerged(pMergeId);
            expect(await prisma.personRole.count({ where: { personId: pMergeId, role: "BOARD" } })).toBe(1);
            expect(await prisma.personRole.count({ where: { personId: pKeepId } })).toBe(0);
        });

        it("refuses to move BOARD onto a keeper whose household is DENIED", async () => {
            await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: "DENIED" } });
            await prisma.personRole.create({ data: { personId: pMergeId, role: "BOARD" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(409);

            await expectNotMerged(pMergeId);
            expect(await prisma.personRole.count({ where: { personId: pKeepId, role: "BOARD" } })).toBe(0);
        });

        // The repoint AND the proof it isn't over-refused: two DIFFERENT reviewers each
        // naming one of the duplicate identities is an ordinary 2-of-N review.
        it("moves BackgroundCheckAttestation.subjectPersonId, even when another reviewer named the survivor", async () => {
            const reviewer2 = await fixtureClient.person.create({ data: { name: "Second Reviewer", isHouseholdLead: true, householdId: await makeHousehold("Reviewer Two Household") } });
            extraPersonIds.push(reviewer2.id);
            const process = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: await makeHousehold("Requesting Household") } });
            createdProcessIds.push(process.id);

            await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: reviewer2.id, subjectPersonId: pKeepId, result: "APPROVE" } });
            const mergeSide = await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: actorId, subjectPersonId: pMergeId, result: "APPROVE" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await prisma.backgroundCheckAttestation.findUnique({ where: { id: mergeSide.id } }))?.subjectPersonId).toBe(pKeepId);
            expect(await prisma.backgroundCheckAttestation.count({ where: { processId: process.id, subjectPersonId: pKeepId } })).toBe(2);
            expect(await movedTallies()).toMatchObject({ bgAttestationSubjects: { migrated: 1, left: 0 } });
        });
    });

    // The collision check covers the subject half of
    // @@unique([processId, reviewerId, subjectPersonId]), not `processId` alone.
    describe("subject-side attestation collision", () => {
        /** One reviewer attested BOTH records as the subject of one process. */
        const seedSubjectCollision = async () => {
            const process = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: await makeHousehold("Requesting Household") } });
            createdProcessIds.push(process.id);
            await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: actorId, subjectPersonId: pKeepId, result: "APPROVE" } });
            await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId: actorId, subjectPersonId: pMergeId, result: "APPROVE" } });
            return process.id;
        };

        it("409s, naming the collision, and moves nothing", async () => {
            await seedSubjectCollision();

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(409);
            const data = await res.json();
            // Neither record is the REVIEWER here — only the widened key sees this.
            expect((data.collisions as { type: string }[]).map(c => c.type)).toEqual(['bgAttestationSubject']);
            expect(data.error).toContain("subject of the same background check");

            await expectNotMerged(pMergeId);
            expect(await prisma.backgroundCheckAttestation.count({ where: { subjectPersonId: pMergeId } })).toBe(1);
        });

        it("analyze reports it too, so the picker warns before the operator commits", async () => {
            await seedSubjectCollision();

            const res = await analyzeGET(analyzeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
            const { collisions } = await res.json();
            expect((collisions as { type: string }[]).map(c => c.type)).toEqual(['bgAttestationSubject']);
            expect(collisions[0].message).toContain("subject of the same background check");
        });
    });

    // One record REVIEWED an attestation naming the other as SUBJECT. Only one row
    // exists, so no unique constraint fires: the subjectPersonId repoint silently
    // makes reviewerId === subjectPersonId, and approvalsForSubject counts that
    // self-approval toward REQUIRED_APPROVALS.
    describe("cross-role attestation collision (reviewer of the other's own check)", () => {
        const seedCrossRole = async (reviewerId: number, subjectPersonId: number) => {
            const process = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'PENDING_BG_REVIEW'), requestedForHouseholdId: await makeHousehold("Requesting Household") } });
            createdProcessIds.push(process.id);
            return prisma.backgroundCheckAttestation.create({ data: { processId: process.id, reviewerId, subjectPersonId, result: "APPROVE" } });
        };

        it("409s when the KEEPER reviewed an attestation naming the merged-away record", async () => {
            const att = await seedCrossRole(pKeepId, pMergeId);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(409);
            const data = await res.json();
            expect((data.collisions as { type: string }[]).map(c => c.type)).toEqual(['bgAttestationCrossRole']);
            expect(data.error).toContain("reviewer of their own background check");

            // The row is untouched — no self-review was created.
            const after = await prisma.backgroundCheckAttestation.findUnique({ where: { id: att.id } });
            expect(after?.subjectPersonId).toBe(pMergeId);
            expect(after?.reviewerId).not.toBe(after?.subjectPersonId);
            await expectNotMerged(pMergeId);
        });

        it("409s in the other direction too — merged-away record as reviewer, keeper as subject", async () => {
            await seedCrossRole(pMergeId, pKeepId);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(409);
            expect(((await res.json()).collisions as { type: string }[]).map(c => c.type)).toEqual(['bgAttestationCrossRole']);
        });

        it("analyze reports it, both directions", async () => {
            await seedCrossRole(pKeepId, pMergeId);

            const res = await analyzeGET(analyzeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);
            const { collisions } = await res.json();
            expect((collisions as { type: string }[]).map(c => c.type)).toEqual(['bgAttestationCrossRole']);
            expect(collisions[0].message).toContain("reviewer of their own background check");

            // Direction-independent: the same pair swapped reports the same collision.
            const swapped = await analyzeGET(analyzeReq(pMergeId, pKeepId));
            expect(((await swapped.json()).collisions as { type: string }[]).map(c => c.type)).toEqual(['bgAttestationCrossRole']);
        });
    });

    // A cleared check stands through the merge, whichever way both records are on it.
    describe("a cleared check both records are on", () => {
        const CLEARED = new Date("2026-06-01");
        const seedCleared = async (rows: { reviewerId: number; subjectPersonId: number }[], subjectPersonId?: number) => {
            const process = await fixtureClient.orgMembershipProcess.create({ data: { kind: "PERSON_BG", ...applicationTracks('PERSON_BG', 'ACTIVE'), bgClearedAt: CLEARED, subjectPersonId, requestedForHouseholdId: await makeHousehold("Requesting Household") } });
            createdProcessIds.push(process.id);
            for (const row of rows) await prisma.backgroundCheckAttestation.create({ data: { processId: process.id, ...row, result: "APPROVE" } });
            return process.id;
        };
        const rowsOf = (processId: number) => prisma.backgroundCheckAttestation.findMany({ where: { processId }, select: { reviewerId: true, subjectPersonId: true } });
        const clearedAt = async (id: number) => (await prisma.orgMembershipProcess.findUnique({ where: { id } }))?.bgClearedAt;

        it("keeps the check when both reviewed it, and logs the duplicate decision it deletes", async () => {
            const processId = await seedCleared([{ reviewerId: pKeepId, subjectPersonId: actorId }, { reviewerId: pMergeId, subjectPersonId: actorId }]);
            const dropped = await prisma.backgroundCheckAttestation.findFirstOrThrow({ where: { processId, reviewerId: pMergeId } });

            const analysis = await (await analyzeGET(analyzeReq(pKeepId, pMergeId))).json();
            expect(analysis.collisions).toEqual([]);
            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect(await rowsOf(processId)).toEqual([{ reviewerId: pKeepId, subjectPersonId: actorId }]);
            expect(await clearedAt(processId)).toEqual(CLEARED);
            const log = await prisma.auditLog.findFirst({ where: { tableName: "BackgroundCheckAttestation", action: "DELETE", affectedEntityId: dropped.id } });
            expect(log?.oldData).toMatchObject({ processId, reviewerId: pMergeId, subjectPersonId: actorId, result: "APPROVE" });
        });

        it("applies the check to the survivor when one record reviewed the other", async () => {
            const processId = await seedCleared([{ reviewerId: pKeepId, subjectPersonId: pMergeId }], pMergeId);
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: CLEARED } });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect((await prisma.person.findUnique({ where: { id: pKeepId } }))?.lastBackgroundCheck).toEqual(CLEARED);
            expect((await prisma.orgMembershipProcess.findUnique({ where: { id: processId } }))?.subjectPersonId).toBe(pKeepId);
            expect(await clearedAt(processId)).toEqual(CLEARED);
        });

        it("keeps one decision when one reviewer approved both records", async () => {
            const processId = await seedCleared([{ reviewerId: actorId, subjectPersonId: pKeepId }, { reviewerId: actorId, subjectPersonId: pMergeId }]);

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect(await rowsOf(processId)).toEqual([{ reviewerId: actorId, subjectPersonId: pKeepId }]);
        });
    });

    // One human owes ONE background check: both sides can hold an open PERSON_BG, and
    // re-pointing both at the survivor would leave two concurrent 2-of-N reviews.
    describe("duplicate open PERSON_BG on both merge subjects", () => {
        const openPersonBg = (personId: number, extra: { status?: "PENDING_BG_REVIEW" | "BLOCKED"; bgConsentAt?: Date } = {}) =>
            fixtureClient.orgMembershipProcess.create({
                data: { kind: "PERSON_BG", subjectPersonId: personId, ...applicationTracks("PERSON_BG", extra.status ?? "PENDING_BG_REVIEW"), bgConsentAt: extra.bgConsentAt ?? null },
            });

        const openForKeeper = () =>
            prisma.orgMembershipProcess.findMany({
                where: { kind: "PERSON_BG", subjectPersonId: pKeepId, status: { in: ["PENDING_BG_REVIEW", "BLOCKED"] } },
            });

        it("leaves the survivor exactly one open PERSON_BG, archiving the less-advanced row", async () => {
            const keeperProc = await openPersonBg(pKeepId);
            const mergedAwayProc = await openPersonBg(pMergeId, { bgConsentAt: new Date() }); // further along: submitted for review
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const open = await openForKeeper();
            expect(open.map(p => p.id)).toEqual([mergedAwayProc.id]);

            // The loser is ARCHIVED (not deleted), with archiveApplication's audit shape
            // so the board can unarchive it if the merge picked wrong.
            const loser = await prisma.orgMembershipProcess.findUnique({ where: { id: keeperProc.id } });
            expect(loser?.status).toBe("ARCHIVED");
            expect(loser?.subjectPersonId).toBe(pKeepId);
            const log = await prisma.auditLog.findFirst({ where: { tableName: "OrgMembershipProcess", affectedEntityId: keeperProc.id } });
            expect(log?.oldData).toMatchObject({ status: "PENDING_BG_REVIEW" });
            expect(log?.newData).toMatchObject({ status: "ARCHIVED", survivorProcessId: mergedAwayProc.id });

            const mergeLog = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
            expect((mergeLog?.newData as { moved: { personBgArchived: number } }).moved.personBgArchived).toBe(1);
        });

        it("keeps the row with attestations when neither has consent", async () => {
            const keeperProc = await openPersonBg(pKeepId);
            const mergedAwayProc = await openPersonBg(pMergeId);
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);
            await prisma.backgroundCheckAttestation.create({ data: { processId: keeperProc.id, reviewerId: actorId, result: "APPROVE" } });

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const open = await openForKeeper();
            expect(open.map(p => p.id)).toEqual([keeperProc.id]);
            // The reviewer's work is not orphaned onto the archived row.
            expect(await prisma.backgroundCheckAttestation.count({ where: { processId: keeperProc.id } })).toBe(1);
        });

        it("refuses to meet a BLOCKED row with an open review, archiving neither", async () => {
            const keeperProc = await openPersonBg(pKeepId, { bgConsentAt: new Date() });
            const mergedAwayProc = await openPersonBg(pMergeId, { status: "BLOCKED" });
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(409);

            await expectNotMerged(pMergeId);
            const statuses = await prisma.orgMembershipProcess.findMany({ where: { id: { in: [keeperProc.id, mergedAwayProc.id] } }, select: { status: true }, orderBy: { id: "asc" } });
            expect(statuses.map(p => p.status)).toEqual(["PENDING_BG_REVIEW", "BLOCKED"]);
        });

        it("leaves a single open PERSON_BG alone (nothing to resolve)", async () => {
            const mergedAwayProc = await openPersonBg(pMergeId);
            createdProcessIds.push(mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const open = await openForKeeper();
            expect(open.map(p => ({ id: p.id, status: p.status }))).toEqual([{ id: mergedAwayProc.id, status: "PENDING_BG_REVIEW" }]);
        });
    });

    // One human holds ONE open Key Volunteer agreement: re-pointing both sides' open
    // agreements at the survivor would leave two.
    describe("duplicate open Key Volunteer agreement on both merge subjects", () => {
        const openKva = (personId: number, extra: { agreementVersion?: number; zohoEnvelopeId?: string } = {}) =>
            fixtureClient.orgMembershipProcess.create({
                data: {
                    kind: "KEY_VOLUNTEER_AGREEMENT",
                    subjectPersonId: personId,
                    ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'),
                    agreementVersion: extra.agreementVersion ?? 1,
                    zohoEnvelopeId: extra.zohoEnvelopeId ?? null,
                },
            });

        const openForKeeper = () =>
            prisma.orgMembershipProcess.findMany({
                where: { kind: "KEY_VOLUNTEER_AGREEMENT", subjectPersonId: pKeepId, status: "PENDING_EXTERNAL_ACTION" },
            });

        beforeEach(() => mockRecallSigningRequests.mockClear());

        it("leaves the survivor exactly one open agreement, archiving and recalling the less-advanced row", async () => {
            const envelope = `kva-merge-${Date.now()}`;
            const keeperProc = await openKva(pKeepId, { zohoEnvelopeId: envelope });
            const mergedAwayProc = await openKva(pMergeId, { agreementVersion: 2 }); // newer version wins
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            const open = await openForKeeper();
            expect(open.map(p => p.id)).toEqual([mergedAwayProc.id]);

            const loser = await prisma.orgMembershipProcess.findUnique({ where: { id: keeperProc.id } });
            expect(loser?.status).toBe("ARCHIVED");
            expect(loser?.archivedFromStatus).toBe("PENDING_EXTERNAL_ACTION");
            const log = await prisma.auditLog.findFirst({ where: { tableName: "OrgMembershipProcess", affectedEntityId: keeperProc.id } });
            expect(log?.oldData).toMatchObject({ status: "PENDING_EXTERNAL_ACTION" });
            expect(log?.newData).toMatchObject({ status: "ARCHIVED", survivorProcessId: mergedAwayProc.id });

            const mergeLog = await prisma.auditLog.findFirst({ where: { tableName: "Person", affectedEntityId: pKeepId, secondaryAffectedEntity: pMergeId } });
            expect((mergeLog?.newData as { moved: { kvaArchived: number } }).moved.kvaArchived).toBe(1);
            expect(mockRecallSigningRequests).toHaveBeenCalledWith([envelope]);
        });

        it("moves the agreements' signing requests to the survivor and closes the archived one's as a merge", async () => {
            const actor = systemActor("system:membership-bg-settle");
            const keeperProc = await prisma.$transaction((tx) => createKva(tx, pKeepId, 1, actor));
            const mergedAwayProc = await prisma.$transaction((tx) => createKva(tx, pMergeId, 2, actor));
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect(await prisma.signingRequest.findUnique({ where: { id: mergedAwayProc.id } })).toMatchObject({ subjectPersonId: pKeepId, archivedAt: null });
            expect(await prisma.signingRequest.findUnique({ where: { id: keeperProc.id } })).toMatchObject({ subjectPersonId: pKeepId, archivedReason: "MERGE" });
        });

        it("keeps the row with a Zoho request at the same version", async () => {
            const keeperProc = await openKva(pKeepId);
            const mergedAwayProc = await openKva(pMergeId, { zohoEnvelopeId: `kva-merge-${Date.now()}` });
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await openForKeeper()).map(p => p.id)).toEqual([mergedAwayProc.id]);
            // The archived row never reached Zoho, so there is nothing to recall.
            expect(mockRecallSigningRequests).toHaveBeenCalledWith([]);
        });

        it("keeps the older row when neither is further along", async () => {
            const keeperProc = await openKva(pKeepId);
            const mergedAwayProc = await openKva(pMergeId);
            createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await openForKeeper()).map(p => p.id)).toEqual([keeperProc.id]);
        });

        it("leaves a single open agreement alone (nothing to resolve)", async () => {
            const mergedAwayProc = await openKva(pMergeId);
            createdProcessIds.push(mergedAwayProc.id);

            const res = await POST(mergeReq(pKeepId, pMergeId));
            expect(res.status).toBe(200);

            expect((await openForKeeper()).map(p => p.id)).toEqual([mergedAwayProc.id]);
            expect(mockRecallSigningRequests).toHaveBeenCalledWith([]);
        });

        describe("beside an agreement already signed", () => {
            const CURRENT = 3;
            let adopterId: number;
            let adopterHouseholdId: number;

            beforeAll(async () => {
                adopterHouseholdId = (await prisma.household.create({ data: { name: "Merge Test KVA Adopter Household" } })).id;
                adopterId = (await fixtureClient.person.create({
                    data: { name: "KVA Adopter", email: "kva-adopter@example.com", isBoardMember: true, isHouseholdLead: true, householdId: adopterHouseholdId },
                })).id;
                await prisma.agreementDocumentVersion.create({
                    data: {
                        document: "KEY_VOLUNTEER", version: CURRENT, minimumVersion: CURRENT, adoptedById: adopterId,
                        s3Key: `agreements/key-volunteer/${CURRENT}.pdf`, sha256: "0".repeat(64), byteSize: 1, pageCount: 1,
                    },
                });
            });

            afterAll(async () => {
                await prisma.agreementDocumentVersion.deleteMany({ where: { adoptedById: adopterId } });
                await prisma.person.deleteMany({ where: { id: adopterId } });
                await prisma.household.deleteMany({ where: { id: adopterHouseholdId } });
            });

            const signedKva = (personId: number, agreementVersion: number) =>
                fixtureClient.orgMembershipProcess.create({
                    data: { kind: "KEY_VOLUNTEER_AGREEMENT", subjectPersonId: personId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'ACTIVE'), agreementVersion, contractSignedAt: new Date() },
                });

            const statusOf = async (id: number) => (await prisma.orgMembershipProcess.findUnique({ where: { id } }))?.status;

            it("archives the open agreement and recalls its request when the other is signed at the current version", async () => {
                const envelope = `kva-merge-signed-${Date.now()}`;
                const signedProc = await signedKva(pKeepId, CURRENT);
                const mergedAwayProc = await openKva(pMergeId, { agreementVersion: CURRENT, zohoEnvelopeId: envelope });
                createdProcessIds.push(signedProc.id, mergedAwayProc.id);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(200);

                expect(await openForKeeper()).toEqual([]);
                expect(await statusOf(signedProc.id)).toBe("ACTIVE");
                const loser = await prisma.orgMembershipProcess.findUnique({ where: { id: mergedAwayProc.id } });
                expect(loser?.status).toBe("ARCHIVED");
                expect(loser?.archivedFromStatus).toBe("PENDING_EXTERNAL_ACTION");
                const log = await prisma.auditLog.findFirst({ where: { tableName: "OrgMembershipProcess", affectedEntityId: mergedAwayProc.id } });
                expect(log?.newData).toMatchObject({ status: "ARCHIVED", survivorProcessId: signedProc.id });
                expect(mockRecallSigningRequests).toHaveBeenCalledWith([envelope]);
            });

            it("keeps the open agreement as the re-sign when the signed one is below the current version", async () => {
                const signedProc = await signedKva(pMergeId, CURRENT - 1);
                const keeperProc = await openKva(pKeepId, { agreementVersion: CURRENT });
                createdProcessIds.push(signedProc.id, keeperProc.id);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(200);

                expect((await openForKeeper()).map(p => p.id)).toEqual([keeperProc.id]);
                expect(await statusOf(signedProc.id)).toBe("ACTIVE");
                expect(mockRecallSigningRequests).toHaveBeenCalledWith([]);
            });

            it("leaves two agreements signed at the current version unchanged", async () => {
                const keeperProc = await signedKva(pKeepId, CURRENT);
                const mergedAwayProc = await signedKva(pMergeId, CURRENT);
                createdProcessIds.push(keeperProc.id, mergedAwayProc.id);

                const res = await POST(mergeReq(pKeepId, pMergeId));
                expect(res.status).toBe(200);

                const keeperKvas = await prisma.orgMembershipProcess.findMany({
                    where: { kind: "KEY_VOLUNTEER_AGREEMENT", subjectPersonId: pKeepId },
                    orderBy: { id: "asc" },
                });
                expect(keeperKvas.map(p => [p.id, p.status])).toEqual([[keeperProc.id, "ACTIVE"], [mergedAwayProc.id, "ACTIVE"]]);
                expect(mockRecallSigningRequests).toHaveBeenCalledWith([]);
            });
        });
    });

    // A merge that would change a
    // disputed person's check facts waits for the Board to settle the dispute.
    describe("a disputed background check", () => {
        const NEWER = new Date("2026-03-01T00:00:00Z");
        const OLDER = new Date("2025-03-01T00:00:00Z");

        async function personBg(personId: number, status: "PENDING_BG_REVIEW" | "BLOCKED") {
            const process = await fixtureClient.orgMembershipProcess.create({
                data: { kind: "PERSON_BG", subjectPersonId: personId, ...applicationTracks("PERSON_BG", status), bgConsentAt: new Date() },
            });
            createdProcessIds.push(process.id);
            return process;
        }

        async function refused(keepId: number, mergeId: number, reviewId: number) {
            const res = await POST(mergeReq(keepId, mergeId));
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain(`#${reviewId}`);
            await expectNotMerged(mergeId);
        }

        it("refuses a person disputed by their own review when a newer date would be carried onto them", async () => {
            const review = await personBg(pKeepId, "BLOCKED");
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: OLDER } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: NEWER } });

            await refused(pKeepId, pMergeId, review.id);
            expect((await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } })).lastBackgroundCheck).toEqual(OLDER);
        });

        it("allows it when the incoming date is older and no review moves onto them", async () => {
            const review = await personBg(pKeepId, "BLOCKED");
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: NEWER } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: OLDER } });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            await expectMergedAway(pMergeId, pKeepId);
            expect((await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: review.id } })).status).toBe("BLOCKED");
        });

        it("refuses a second review moved onto a disputed person", async () => {
            const review = await personBg(pKeepId, "BLOCKED");
            await personBg(pMergeId, "PENDING_BG_REVIEW");

            await refused(pKeepId, pMergeId, review.id);
        });

        describe("by a BLOCKED household application, which names nobody", () => {
            let applicationId: number;

            beforeEach(async () => {
                const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: "NONE" } });
                const application = await fixtureClient.orgMembershipProcess.create({ data: { orgMembershipId: membership.id, kind: "INITIAL", membershipYear: TEST_MEMBERSHIP_YEAR, ...applicationTracks('INITIAL', 'BLOCKED') } });
                createdProcessIds.push(application.id);
                applicationId = application.id;
                await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: NEWER } });
            });

            it("refuses a lead of the household", async () => {
                await prisma.person.update({ where: { id: pKeepId }, data: { isHouseholdLead: true } });

                await refused(pKeepId, pMergeId, applicationId);
            });

            it("leaves a member who is not a lead undisputed", async () => {
                expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);
            });
        });

        it("allows a merge that changes the check facts of people nobody disputes", async () => {
            await personBg(pKeepId, "PENDING_BG_REVIEW");
            await personBg(pMergeId, "PENDING_BG_REVIEW");
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: NEWER } });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect((await prisma.person.findUniqueOrThrow({ where: { id: pKeepId } })).lastBackgroundCheck).toEqual(NEWER);
        });
    });

    // A merge changes who is in which household and may carry a newer check date onto
    // the survivor, so it settles both households on their people's checks afterwards.
    describe("household settle after the merge", () => {
        // Only month/day matter — nextBoundary projects it onto the coming year.
        const BOUNDARY_SEED = new Date(Date.UTC(2000, 7, 1));
        const RECHECK_MONTHS = 24;
        const FRESH = new Date();
        const STALE = new Date(Date.now() - 5 * 365 * 24 * 3600 * 1000);
        let savedSettings: { bgRecheckMonths: number; orgMembershipYearBoundary: Date | null } | null = null;
        let hadSettings = false;
        let membershipId: number;

        beforeAll(async () => {
            const prev = await prisma.boardSettings.findUnique({ where: { id: 1 } });
            hadSettings = !!prev;
            savedSettings = prev ? { bgRecheckMonths: prev.bgRecheckMonths, orgMembershipYearBoundary: prev.orgMembershipYearBoundary } : null;
            await prisma.boardSettings.upsert({
                where: { id: 1 },
                create: { id: 1, bgRecheckMonths: RECHECK_MONTHS, orgMembershipYearBoundary: BOUNDARY_SEED },
                update: { bgRecheckMonths: RECHECK_MONTHS, orgMembershipYearBoundary: BOUNDARY_SEED },
            });
        });

        afterAll(async () => {
            if (hadSettings && savedSettings) await prisma.boardSettings.update({ where: { id: 1 }, data: savedSettings });
            else await prisma.boardSettings.delete({ where: { id: 1 } }).catch(() => {});
        });

        beforeEach(async () => {
            // The keeper is the household's only lead and has no check of its own, so the
            // carried date is what makes the household qualify.
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { isHouseholdLead: true, lastBackgroundCheck: null } });
            await prisma.person.deleteMany({ where: { householdId, name: HOUSEHOLD_LEAD_NAME } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: FRESH } });
            const membership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId, status: "NONE" } });
            membershipId = membership.id;
        });

        afterEach(async () => {
            // Settle writes as a system actor, which the outer teardown's actorId filter misses,
            // and may open a check review requested for a household.
            const households = [householdId, ...extraHouseholdIds];
            const opened = await prisma.orgMembershipProcess.findMany({ where: { requestedForHouseholdId: { in: households } }, select: { id: true } });
            const ids = [...createdProcessIds, ...opened.map((p) => p.id)];
            await prisma.auditLog.deleteMany({ where: { tableName: "OrgMembershipProcess", affectedEntityId: { in: ids } } });
            await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: opened.map((p) => p.id) } } });
        });

        async function makeApplication(status: OrgMembershipProcessStatus, extra: Record<string, unknown> = {}, orgMembershipId = membershipId) {
            const process = await prisma.orgMembershipProcess.create({
                data: { orgMembershipId, kind: "INITIAL", membershipYear: testMembershipYear(BOUNDARY_SEED), status, ...extra },
            });
            createdProcessIds.push(process.id);
            return process;
        }

        async function personBg(personId: number, status: "PENDING_BG_REVIEW" | "BLOCKED") {
            const process = await fixtureClient.orgMembershipProcess.create({
                data: { kind: "PERSON_BG", subjectPersonId: personId, ...applicationTracks("PERSON_BG", status), bgConsentAt: new Date() },
            });
            createdProcessIds.push(process.id);
            return process;
        }

        /** A review whose rejection the Board reset: its person stays disputed until two new approvals. */
        async function sentBackReview(personId: number) {
            const review = await personBg(personId, "PENDING_BG_REVIEW");
            await prisma.auditLog.create({
                data: { actorId, action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: review.id, oldData: { status: "BLOCKED" }, newData: { status: "PENDING_BG_REVIEW", action: "board reset" } },
            });
            return review;
        }

        const reload = (id: number) => prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id } });

        it("stamps and advances a PENDING_EXTERNAL_ACTION row whose agreement is already signed", async () => {
            const process = await makeApplication("PENDING_EXTERNAL_ACTION", { contractSignedAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect(after.bgClearedAt).not.toBeNull();
            expect(after.status).toBe("PENDING_PAYMENT");
        });

        it("stamps an unsigned PENDING_EXTERNAL_ACTION row without moving its status", async () => {
            const process = await makeApplication("PENDING_EXTERNAL_ACTION");

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect(after.bgClearedAt).not.toBeNull();
            expect(after.status).toBe("PENDING_EXTERNAL_ACTION");
        });

        it("stamps a PENDING_PAYMENT row", async () => {
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect(after.bgClearedAt).not.toBeNull();
            expect(after.status).toBe("PENDING_PAYMENT");
        });

        it("clears a PENDING_BG_REVIEW row, moving the status in the same write", async () => {
            const process = await makeApplication("PENDING_BG_REVIEW", { contractSignedAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect(after.bgClearedAt).not.toBeNull();
            expect(after.status).toBe("PENDING_PAYMENT");
        });

        it("activates a paid PENDING_BG_CLEARANCE household, without dating anyone's own check", async () => {
            const process = await makeApplication("PENDING_BG_CLEARANCE", { contractSignedAt: new Date(), bgConsentAt: new Date(), paidAt: new Date() });
            const child = await fixtureClient.person.create({ data: { name: "Adult Child", householdId, isHouseholdLead: false } });
            extraPersonIds.push(child.id);

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect({ status: after.status, cleared: after.bgClearedAt !== null }).toEqual({ status: "ACTIVE", cleared: true });
            expect((await prisma.orgMembership.findUniqueOrThrow({ where: { id: membershipId } })).status).toBe("ACTIVE");
            expect((await prisma.person.findUniqueOrThrow({ where: { id: child.id } })).lastBackgroundCheck).toBeNull();
        });

        it("clears a parked row when the household already qualified before the merge", async () => {
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: FRESH } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: null } });
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect((await reload(process.id)).bgClearedAt).not.toBeNull();
        });

        it("holds the application while another adult in the household is disputed", async () => {
            const spouse = await fixtureClient.person.create({ data: { name: "Disputed Spouse", householdId } });
            extraPersonIds.push(spouse.id);
            await sentBackReview(spouse.id);
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect({ status: after.status, cleared: after.bgClearedAt }).toEqual({ status: "PENDING_PAYMENT", cleared: null });
        });

        it("blocks the keeper's household when a rejected review moves onto the keeper", async () => {
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: FRESH } });
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: null } });
            const review = await personBg(pMergeId, "BLOCKED");
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect((await reload(review.id)).subjectPersonId).toBe(pKeepId);
            const after = await reload(process.id);
            expect({ status: after.status, cleared: after.bgClearedAt }).toEqual({ status: "BLOCKED", cleared: null });
        });

        it("settles the merged-away record's household too, once the disputed person has left it", async () => {
            const otherHouseholdId = await makeHousehold("Merged-Away Household");
            const otherMembership = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: otherHouseholdId, status: "NONE" } });
            const otherLead = await fixtureClient.person.create({ data: { name: "Other Lead", householdId: otherHouseholdId, isHouseholdLead: true, lastBackgroundCheck: FRESH } });
            extraPersonIds.push(otherLead.id);
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { householdId: otherHouseholdId, lastBackgroundCheck: null } });
            await fixtureClient.person.update({ where: { id: pKeepId }, data: { lastBackgroundCheck: FRESH } });
            await sentBackReview(pMergeId);
            const otherApp = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() }, otherMembership.id);

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            expect((await reload(otherApp.id)).bgClearedAt).not.toBeNull();
        });

        it("stamps nothing when the carried check is outside the recheck window", async () => {
            await fixtureClient.person.update({ where: { id: pMergeId }, data: { lastBackgroundCheck: STALE } });
            const process = await makeApplication("PENDING_BG_REVIEW", { contractSignedAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect({ status: after.status, cleared: after.bgClearedAt }).toEqual({ status: "PENDING_BG_REVIEW", cleared: null });
        });

        it("never unstamps or re-stamps an already-cleared row", async () => {
            const clearedAt = new Date(Date.now() - 30 * 24 * 3600 * 1000);
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date(), bgClearedAt: clearedAt });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(process.id);
            expect(after.bgClearedAt?.getTime()).toBe(clearedAt.getTime());
            expect(await prisma.auditLog.count({ where: { tableName: "OrgMembershipProcess", affectedEntityId: process.id } })).toBe(0);
        });

        it("never touches a PERSON_BG re-pointed onto the survivor", async () => {
            const review = await personBg(pMergeId, "PENDING_BG_REVIEW");

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(review.id);
            expect({ status: after.status, cleared: after.bgClearedAt, subject: after.subjectPersonId })
                .toEqual({ status: "PENDING_BG_REVIEW", cleared: null, subject: pKeepId });
        });

        it("never touches a PERSON_AGREEMENT re-pointed onto the survivor", async () => {
            const agreement = await fixtureClient.orgMembershipProcess.create({
                data: { kind: "PERSON_AGREEMENT", membershipYear: testMembershipYear(BOUNDARY_SEED), subjectPersonId: pMergeId, ...applicationTracks('PERSON_AGREEMENT', 'PENDING_EXTERNAL_ACTION') },
            });
            createdProcessIds.push(agreement.id);
            await makeApplication("PENDING_BG_CLEARANCE", { contractSignedAt: new Date(), bgConsentAt: new Date(), paidAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const after = await reload(agreement.id);
            expect({ status: after.status, cleared: after.bgClearedAt, signed: after.contractSignedAt })
                .toEqual({ status: "PENDING_EXTERNAL_ACTION", cleared: null, signed: null });
        });

        it("records the settle as the system, naming the merge that triggered it", async () => {
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() });

            expect((await POST(mergeReq(pKeepId, pMergeId))).status).toBe(200);

            const archive = await prisma.personMerge.findFirstOrThrow({ where: { fromId: pMergeId } });
            const log = await prisma.auditLog.findFirst({ where: { tableName: "OrgMembershipProcess", affectedEntityId: process.id } });
            expect(log?.actorSystem).toBe("system:membership-bg-settle");
            expect(log?.secondaryAffectedEntity).toBe(householdId);
            expect(log?.newData).toMatchObject({ bgCleared: true, trigger: { kind: "merge", personMergeId: archive.id } });
        });

        it("settles after a merge run outside a request", async () => {
            const process = await makeApplication("PENDING_PAYMENT", { contractSignedAt: new Date(), bgConsentAt: new Date() });

            const boardActor = { id: actorId, isBoardMember: true, isSysadmin: false, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false };
            const prepared = await prepareMerge(boardActor, pKeepId, pMergeId, { name: "keep", identity: "keep" });
            if (!("plan" in prepared)) throw new Error(`merge refused: ${prepared.refused.error}`);
            await executeMerge(prepared.plan, boardActor);

            expect((await reload(process.id)).bgClearedAt).not.toBeNull();
        });
    });

    // Both-open visits are refused.
    it("409s when both persons have an open visit", async () => {
        await prisma.visit.create({ data: { personId: pKeepId, arrivedAt: new Date(Date.now() - 3600000) } });
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 7200000) } });
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 10800000), departedAt: new Date(Date.now() - 9800000) } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(409);
        const data = await res.json();
        expect((data.collisions as { type: string }[]).some(c => c.type === 'openVisit')).toBe(true);
        await expectNotMerged(pMergeId);
    });

    // Merge-side-only open visit migrates successfully.
    it("moves a merge-side open visit when keeper has no open visit", async () => {
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 7200000) } });
        await prisma.visit.create({ data: { personId: pMergeId, arrivedAt: new Date(Date.now() - 10800000), departedAt: new Date(Date.now() - 9800000) } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        const keeperVisits = await prisma.visit.findMany({ where: { personId: pKeepId } });
        expect(keeperVisits.length).toBe(2);
        expect(keeperVisits.filter(v => v.departedAt === null).length).toBe(1);
        expect(await prisma.visit.count({ where: { personId: pMergeId } })).toBe(0);
    });

    it("accounts move: login-follows-survivor via the same query the NextAuth adapter uses", async () => {
        await prisma.account.create({ data: { userId: pMergeId, type: "oauth", provider: "google", providerAccountId: "acct-login-follow" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        // getUserByAccount's exact query shape (auth-options.ts:103-108).
        const account = await prisma.account.findUnique({
            where: { provider_providerAccountId: { provider: "google", providerAccountId: "acct-login-follow" } },
            include: { user: true },
        });
        expect(account?.user?.id).toBe(pKeepId);

        // getUserByEmail's exact query shape (auth-options.ts:98-100) — placeholder, resolves nobody.
        const byOriginalEmail = await prisma.person.findUnique({ where: { email: "merge@example.com" } });
        expect(byOriginalEmail).toBeNull();
    });

    // A ProgramParticipant collision refuses the merge entirely.
    it("enrollment collision refuses instead of leaving a seat on the merged-away record", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Cap Gate Program"), maxParticipants: 5 } });
        createdProgramId = program.id;
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pKeepId } });
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pMergeId } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(409);
        const data = await res.json();
        expect(data.error).toContain("Cap Gate Program");
    });

    // A non-colliding enrollment moves to the keeper, leaving no residue on the merged-away record to audit.
    it("match-audit: a non-colliding enrollment migrates to the keeper normally", async () => {
        const program = await prisma.program.create({ data: { leadMentorId: programLeaderId, appliesToYear: 2026, startAt: new Date('2026-01-01'), endAt: new Date('2026-12-31'), ...fixtureProgramName("Match Audit Program"), shopifyVariantId: "variant-match-audit" } });
        createdProgramId = program.id;
        await fixtureClient.programParticipant.create({ data: { programId: program.id, personId: pMergeId, status: "ACTIVE" } });

        const res = await POST(mergeReq(pKeepId, pMergeId));
        expect(res.status).toBe(200);

        const result = await runMatchAudit();
        expect(result.enrollments.some(e => e.personId === pMergeId)).toBe(false);
        expect(result.enrollments.some(e => e.personId === pKeepId && e.programId === program.id)).toBe(true);
    });
});
