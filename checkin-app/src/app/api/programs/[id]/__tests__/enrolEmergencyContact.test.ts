/**
 * @jest-environment node
 *
 * A family enrols only with a valid emergency contact on file; a staff roster
 * add is exempt.
 */
import type { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { NO_EMERGENCY_CONTACT_TO_ENROL } from "@/lib/emergencyContacts/service";
import { NO_ADULT_LEAD_REFUSAL } from "@/lib/household/adultLead";
import { householdLeadship } from "@/lib/household/leads";
import { changeProgramStockWith } from "@/lib/shopify/stock";
import { hasHouseholdConflict } from "@/lib/conflictOfInterest";
import { ENROLLMENT_CLOSED, lockProgramForClaim, ProgramOffSaleError, SALE_ENDED } from "@/lib/program/capacity";
import { POST as enrol } from "../participants/route";
import { POST as requestPlan } from "../request-payment-plan/route";
import { POST as discountCode } from "../discount-code/route";

process.env.NEXTAUTH_SECRET ||= "enrol-emergency-contact-test-secret";

type SessionUser = { id: number; isSysadmin: boolean; isBoardMember: boolean };
const mockSession: { user: SessionUser } = { user: { id: 2, isSysadmin: false, isBoardMember: false } };
jest.mock("@/lib/auth", () => ({
    withAuth: (_o: unknown, h: (req: unknown, auth: unknown, ctx: unknown) => unknown) =>
        (req: unknown, ctx: unknown) => h(req, { type: "session", user: mockSession.user }, ctx),
}));
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: {
        program: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn() },
        person: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
        programParticipant: { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null), create: jest.fn(), updateMany: jest.fn() },
        emergencyContact: { count: jest.fn() },
        auditLog: { create: jest.fn() },
        boardSettings: { findUnique: jest.fn() },
        $queryRawUnsafe: jest.fn().mockResolvedValue([]),
    },
}));
jest.mock("@/lib/shopify/stock", () => ({
    adjustProgramInventory: jest.fn().mockResolvedValue(true),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual("@/test-helpers/stockWith").forwardStockWith(...a)),
    StockNotRecordedError: class extends Error {},
}));
jest.mock("@/lib/program/capacity", () => ({
    ...jest.requireActual("@/lib/program/capacity"),
    lockProgramForClaim: jest.fn(),
}));
jest.mock("@/lib/household/archiveGuard", () => ({ lockLiveHouseholdsOf: jest.fn() }));
jest.mock("@/lib/conflictOfInterest", () => ({
    hasHouseholdConflict: jest.fn().mockResolvedValue(false),
    sharesHousehold: jest.fn(),
}));
jest.mock("@/lib/household/leads", () => ({
    ...jest.requireActual("@/lib/household/leads"),
    householdLeadship: jest.fn().mockResolvedValue({ householdId: 100, isLead: true }),
}));
jest.mock("@/lib/orgMembership", () => ({
    isMembershipFeeSettled: jest.fn().mockResolvedValue(false),
    isMembershipFeeSettledThrough: jest.fn().mockResolvedValue(false),
    programCoverageDate: jest.fn(),
}));
jest.mock("@/lib/notifications", () => ({ sendNotification: jest.fn() }));
jest.mock("@/lib/scholarshipEmails", () => ({
    resolveScholarshipRecipients: jest.fn().mockResolvedValue([]),
    enqueueReviewTeam: jest.fn().mockResolvedValue([]),
    enqueueScholarshipAck: jest.fn().mockResolvedValue([]),
}));
jest.mock("@/lib/logger", () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    logIntegrationError: jest.fn(),
}));

const db = prisma as unknown as {
    program: { findUnique: jest.Mock; findUniqueOrThrow: jest.Mock };
    person: { findUnique: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
    programParticipant: { findUnique: jest.Mock; create: jest.Mock; updateMany: jest.Mock };
    emergencyContact: { count: jest.Mock };
    auditLog: { create: jest.Mock };
    boardSettings: { findUnique: jest.Mock };
};

const LEAD = { id: 2, isSysadmin: false, isBoardMember: false };
const BOARD = { id: 1, isSysadmin: false, isBoardMember: true };
const CHILD = 3;
const HOUSEHOLD = 100;
const program = {
    id: 10, name: "Robotics", phase: "UPCOMING", enrollmentStatus: "OPEN", orgMemberOnly: false,
    minAge: null, maxAge: null, startAt: null, offSaleAt: null, saleEndedAt: null, maxParticipants: null,
    orgMemberPriceCents: null, nonOrgMemberPriceCents: null, shopifyVariantId: null, claimantShopifyVariantId: null,
};
const params = { params: Promise.resolve({ id: String(program.id) }) };
const post = (body: unknown) => new Request("http://localhost/api/programs/10", {
    method: "POST", body: JSON.stringify(body),
}) as unknown as NextRequest;

beforeEach(() => {
    jest.clearAllMocks();
    mockSession.user = LEAD;
    db.program.findUnique.mockResolvedValue(program);
    db.program.findUniqueOrThrow.mockImplementation(() => db.program.findUnique());
    db.person.findUnique.mockResolvedValue({ dateOfBirth: new Date("2015-01-01"), isDeclaredAdult: false, householdId: HOUSEHOLD });
    db.person.findFirst.mockResolvedValue({ id: LEAD.id, dateOfBirth: null, isDeclaredAdult: true });
    // The household's rows, read for its id and, as its leads, for their ages.
    db.person.findMany.mockResolvedValue([{ householdId: HOUSEHOLD, dateOfBirth: null, isDeclaredAdult: true }]);
    db.programParticipant.findUnique.mockResolvedValue(null);
    db.programParticipant.create.mockResolvedValue({ programId: program.id, personId: CHILD, status: "ACTIVE" });
    db.programParticipant.updateMany.mockResolvedValue({ count: 1 });
    db.boardSettings.findUnique.mockResolvedValue(null);
});

describe("POST /api/programs/[id]/participants", () => {
    it("refuses a family with no valid emergency contact and claims nothing", async () => {
        db.emergencyContact.count.mockResolvedValue(0);
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(NO_EMERGENCY_CONTACT_TO_ENROL);
        expect(db.emergencyContact.count).toHaveBeenCalledWith({ where: expect.objectContaining({ householdId: HOUSEHOLD }) });
        expect(db.programParticipant.create).not.toHaveBeenCalled();
        expect(db.programParticipant.updateMany).not.toHaveBeenCalled();
        expect(changeProgramStockWith).not.toHaveBeenCalled();
    });

    it("enrols a family with a valid emergency contact", async () => {
        db.emergencyContact.count.mockResolvedValue(1);
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(200);
        expect(db.programParticipant.create).toHaveBeenCalledTimes(1);
    });

    it("lets staff add a participant from the roster with no emergency contact", async () => {
        mockSession.user = BOARD;
        db.emergencyContact.count.mockResolvedValue(0);
        const res = await enrol(post({ personId: CHILD, override: true }), params);
        expect(res.status).toBe(200);
        expect(db.programParticipant.create).toHaveBeenCalledTimes(1);
        expect(db.emergencyContact.count).not.toHaveBeenCalled();
    });
});

describe("POST /api/programs/[id]/request-payment-plan", () => {
    beforeEach(() => {
        db.programParticipant.findUnique.mockResolvedValue({
            programId: program.id, personId: CHILD, status: "PENDING", feeHelpRequest: "NONE", program,
            person: { id: CHILD, name: "Kid", householdId: HOUSEHOLD, dateOfBirth: new Date("2015-01-01"), isDeclaredAdult: false },
        });
    });

    it("refuses a family with no valid emergency contact and holds no seat", async () => {
        db.emergencyContact.count.mockResolvedValue(0);
        const res = await requestPlan(post({ personId: CHILD, kind: "SCHOLARSHIP" }), params);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe(NO_EMERGENCY_CONTACT_TO_ENROL);
        expect(db.programParticipant.updateMany).not.toHaveBeenCalled();
        expect(changeProgramStockWith).not.toHaveBeenCalled();
    });

    it("takes the request for a family with a valid emergency contact", async () => {
        db.emergencyContact.count.mockResolvedValue(1);
        const res = await requestPlan(post({ personId: CHILD, kind: "SCHOLARSHIP" }), params);
        expect(res.status).toBe(200);
        expect(db.programParticipant.updateMany).toHaveBeenCalled();
    });

    it("lets staff outside the household request one with no emergency contact", async () => {
        mockSession.user = BOARD;
        db.emergencyContact.count.mockResolvedValue(0);
        const res = await requestPlan(post({ personId: CHILD, kind: "SCHOLARSHIP" }), params);
        expect(res.status).toBe(200);
        expect(db.programParticipant.updateMany).toHaveBeenCalled();
        expect(db.emergencyContact.count).not.toHaveBeenCalled();
    });

    it("refuses staff acting for their own household with no emergency contact", async () => {
        mockSession.user = BOARD;
        (hasHouseholdConflict as jest.Mock).mockResolvedValueOnce(true);
        db.emergencyContact.count.mockResolvedValue(0);
        const res = await requestPlan(post({ personId: CHILD, kind: "SCHOLARSHIP" }), params);
        expect(res.status).toBe(400);
        expect(db.programParticipant.updateMany).not.toHaveBeenCalled();
    });
});

describe("POST /api/programs/[id]/discount-code", () => {
    it("refuses a family with no valid emergency contact and signs no checkout", async () => {
        db.emergencyContact.count.mockResolvedValue(0);
        const res = await discountCode(post({ personIds: [CHILD] }), params);
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.error).toBe(NO_EMERGENCY_CONTACT_TO_ENROL);
        expect(body.signature).toBeUndefined();
    });

    it("signs the checkout for a family with a valid emergency contact", async () => {
        db.emergencyContact.count.mockResolvedValue(1);
        const res = await discountCode(post({ personIds: [CHILD] }), params);
        expect(res.status).toBe(200);
        expect((await res.json()).signature).toEqual(expect.any(String));
    });

    it("refuses someone with no household, even for their own place", async () => {
        (householdLeadship as jest.Mock).mockResolvedValueOnce(null);
        const res = await discountCode(post({ personIds: [LEAD.id] }), params);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "Only a household lead can pay for the household." });
    });
});

// A lead acting for a child takes on a payment, so only a known adult lead may.
describe("a household lead who isn't a known adult", () => {
    beforeEach(() => {
        db.emergencyContact.count.mockResolvedValue(1);
        db.programParticipant.findUnique.mockResolvedValue({
            programId: program.id, personId: CHILD, status: "PENDING", feeHelpRequest: "NONE", program,
            person: { id: CHILD, name: "Kid", householdId: HOUSEHOLD, dateOfBirth: new Date("2015-01-01"), isDeclaredAdult: false },
        });
    });

    it.each([
        ["unknown age", { dateOfBirth: null, isDeclaredAdult: false }, /Add your date of birth/],
        ["a youth", { dateOfBirth: new Date("2012-01-01"), isDeclaredAdult: false }, /under 18/],
    ])("refuses to enroll a child for a lead of %s", async (_label, lead, message) => {
        db.programParticipant.findUnique.mockResolvedValue(null);
        db.person.findFirst.mockResolvedValue(lead);
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(message);
        expect(db.programParticipant.create).not.toHaveBeenCalled();
    });

    it.each([
        ["unknown age", { dateOfBirth: null, isDeclaredAdult: false }, /Add your date of birth/],
        ["a youth", { dateOfBirth: new Date("2012-01-01"), isDeclaredAdult: false }, /under 18/],
    ])("refuses a payment-plan request from a lead of %s", async (_label, lead, message) => {
        db.person.findFirst.mockResolvedValue(lead);
        const res = await requestPlan(post({ personId: CHILD, kind: "SCHOLARSHIP" }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(message);
        expect(db.programParticipant.updateMany).not.toHaveBeenCalled();
    });

    it.each([
        ["unknown age", { dateOfBirth: null, isDeclaredAdult: false }, /Add your date of birth/],
        ["a youth", { dateOfBirth: new Date("2012-01-01"), isDeclaredAdult: false }, /under 18/],
    ])("signs no checkout for a lead of %s", async (_label, lead, message) => {
        db.person.findFirst.mockResolvedValue(lead);
        const res = await discountCode(post({ personIds: [CHILD] }), params);
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toMatch(message);
        expect(body.signature).toBeUndefined();
    });

    it("signs the checkout for a lead who is 18 or over by date of birth", async () => {
        db.person.findFirst.mockResolvedValue({ dateOfBirth: new Date("1985-01-01"), isDeclaredAdult: false });
        const res = await discountCode(post({ personIds: [CHILD] }), params);
        expect(res.status).toBe(200);
        expect((await res.json()).signature).toEqual(expect.any(String));
    });
});

// While no lead of the household is a known adult, nobody in it enrolls anyone.
describe("a household with no adult lead", () => {
    const YOUTH_LEAD = { id: LEAD.id, dateOfBirth: new Date("2011-01-01"), isDeclaredAdult: false };

    beforeEach(() => {
        db.emergencyContact.count.mockResolvedValue(1);
        db.person.findMany.mockResolvedValue([{ householdId: HOUSEHOLD, ...YOUTH_LEAD }]);
    });

    it("refuses its youth lead enrolling a child", async () => {
        db.person.findFirst.mockResolvedValue(YOUTH_LEAD);
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(NO_ADULT_LEAD_REFUSAL);
        expect(db.programParticipant.create).not.toHaveBeenCalled();
    });

    it("refuses a member enrolling themselves", async () => {
        db.person.findUnique.mockResolvedValue({ dateOfBirth: new Date("1990-01-01"), isDeclaredAdult: false, householdId: HOUSEHOLD });
        db.person.findFirst.mockResolvedValue(null);
        const res = await enrol(post({ personId: LEAD.id }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe(NO_ADULT_LEAD_REFUSAL);
        expect(db.programParticipant.create).not.toHaveBeenCalled();
    });

    it("asks a lead with no age on file for theirs", async () => {
        db.person.findMany.mockResolvedValue([{ householdId: HOUSEHOLD, dateOfBirth: null, isDeclaredAdult: false }]);
        db.person.findFirst.mockResolvedValue({ id: LEAD.id, dateOfBirth: null, isDeclaredAdult: false });
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(/Add your date of birth/);
        expect(db.programParticipant.create).not.toHaveBeenCalled();
    });

    it("asks a member with no age on file enrolling themselves for theirs", async () => {
        db.person.findUnique.mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: false, householdId: HOUSEHOLD });
        db.person.findFirst.mockResolvedValue(null);
        const res = await enrol(post({ personId: LEAD.id }), params);
        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(/Add your date of birth/);
        expect(db.programParticipant.create).not.toHaveBeenCalled();
    });

    it("leaves the Board's enrollment from outside the household unchanged", async () => {
        mockSession.user = BOARD;
        db.person.findFirst.mockResolvedValue(null);
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(200);
        expect(db.programParticipant.create).toHaveBeenCalledTimes(1);
    });
});

describe("a household with an adult lead", () => {
    beforeEach(() => db.emergencyContact.count.mockResolvedValue(1));

    it.each([
        ["18 or over by date of birth", { dateOfBirth: new Date("1985-01-01"), isDeclaredAdult: false }],
        ["declared over 25", { dateOfBirth: null, isDeclaredAdult: true }],
    ])("enrolls a child when its lead is %s", async (_label, age) => {
        db.person.findMany.mockResolvedValue([{ householdId: HOUSEHOLD, ...age }]);
        db.person.findFirst.mockResolvedValue({ id: LEAD.id, ...age });
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(200);
        expect(db.programParticipant.create).toHaveBeenCalledTimes(1);
    });
});

// The pre-check read the program open and on sale; the row under the lock decides.
describe("a program that goes off sale while the claim is in flight", () => {
    beforeEach(() => db.emergencyContact.count.mockResolvedValue(1));

    it.each([ENROLLMENT_CLOSED, SALE_ENDED] as const)("refuses with the pre-check's response: %s", async (refusal) => {
        jest.mocked(lockProgramForClaim).mockRejectedValueOnce(new ProgramOffSaleError(refusal));
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: refusal, requiresOverride: true });
        expect(db.programParticipant.create).not.toHaveBeenCalled();
        expect(lockProgramForClaim).toHaveBeenCalledWith(expect.anything(), program.id, 1, true, expect.any(Date));
    });

    it("asks the Board about it, and seats past it once acknowledged", async () => {
        mockSession.user = BOARD;
        db.program.findUniqueOrThrow.mockResolvedValue({ ...program, enrollmentStatus: "CLOSED" });
        const res = await enrol(post({ personId: CHILD }), params);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
            error: ENROLLMENT_CLOSED, requiresOverride: true,
            limits: [{ code: "ENROLLMENT_CLOSED", message: ENROLLMENT_CLOSED }],
        });
        expect(db.programParticipant.create).not.toHaveBeenCalled();

        const confirmed = await enrol(post({ personId: CHILD, override: true, acknowledgedLimits: ["ENROLLMENT_CLOSED"] }), params);
        expect(confirmed.status).toBe(200);
        expect(db.programParticipant.create).toHaveBeenCalledTimes(1);
    });

    it.each([["FULL"], [[1]], [null]])("refuses malformed acknowledged limits: %p", async (acknowledgedLimits) => {
        mockSession.user = BOARD;
        const res = await enrol(post({ personId: CHILD, override: true, acknowledgedLimits }), params);
        expect(res.status).toBe(400);
        expect(db.programParticipant.create).not.toHaveBeenCalled();
    });

    it("lets a Board override seat past it", async () => {
        mockSession.user = BOARD;
        const res = await enrol(post({ personId: CHILD, override: true }), params);
        expect(res.status).toBe(200);
        expect(lockProgramForClaim).toHaveBeenCalledWith(expect.anything(), program.id, 1, false, undefined);
    });
});
