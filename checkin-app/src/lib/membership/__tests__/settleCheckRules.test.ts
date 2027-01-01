import type { ProcessStatus } from "@/lib/membership/lifecycle";
import { blockStep, clearanceNeed, clearedStep, type BlockFacts } from "@/lib/membership/rules/settleCheck";

const at = new Date("2099-03-01T00:00:00Z");
const EVERY_STATUS: Record<ProcessStatus, true> = {
    INTAKE: true, PENDING_EXTERNAL_ACTION: true, PENDING_BG_REVIEW: true, PENDING_PAYMENT: true, PENDING_BG_CLEARANCE: true, ACTIVE: true,
    BLOCKED: true, PENDING_RENEWAL: true, RENEWAL_PENDING_BG: true, ARCHIVED: true, PENDING_REFUND: true,
};
const statuses = Object.keys(EVERY_STATUS) as ProcessStatus[];

const unpaid = { paidAt: null, shopifyOrderId: null };
const paidByOrder = { paidAt: at, shopifyOrderId: "order-1" };

describe("blockStep", () => {
    describe("a BLOCKED application", () => {
        const block = { reviewIds: [7, 8], from: "PENDING_PAYMENT" };
        const lifted: BlockFacts = { block, recordedStillBlocked: 0, orderRead: false };
        const step = (facts: Partial<BlockFacts>, app: { paidAt: Date | null; shopifyOrderId: string | null } = unpaid) => blockStep({ status: "BLOCKED", ...app }, { ...lifted, ...facts });

        it("stops when no check review is recorded as blocking it", () => {
            expect(step({ block: null })).toEqual({ do: "stop" });
            expect(step({ block: null }, paidByOrder)).toEqual({ do: "stop" });
        });

        it("stops while a recorded review is still blocked: one of two lifted, or its person gone from the household", () => {
            expect(step({ recordedStillBlocked: 1 })).toEqual({ do: "stop" });
            expect(step({ recordedStillBlocked: 2 }, paidByOrder)).toEqual({ do: "stop" });
        });

        it("asks for the store's order first when it was paid by one not yet read", () => {
            expect(step({}, paidByOrder)).toEqual({ do: "readOrder" });
        });

        it("resumes once every recorded review is lifted", () => {
            expect(step({})).toEqual({ do: "resume", block });
            expect(step({ orderRead: true }, paidByOrder)).toEqual({ do: "resume", block });
            expect(step({}, { paidAt: at, shopifyOrderId: null })).toEqual({ do: "resume", block });
            expect(step({}, { paidAt: null, shopifyOrderId: "order-1" })).toEqual({ do: "resume", block });
        });
    });

    it.each(statuses.filter((s) => s !== "BLOCKED"))("carries on from %s", (status) => {
        for (const app of [unpaid, paidByOrder]) expect(blockStep({ status, ...app }, { block: null, recordedStillBlocked: 0, orderRead: false })).toEqual({ do: "carryOn" });
    });
});

describe("clearanceNeed", () => {
    const lead = (dateValid: boolean) => ({ isHouseholdLead: true, dateValid });
    const other = (dateValid: boolean) => ({ isHouseholdLead: false, dateValid });

    it("clears a household that qualifies", () => {
        expect(clearanceNeed([lead(true)], true)).toBe("clears");
    });

    it.each<[string, { isHouseholdLead: boolean; dateValid: boolean }[]]>([
        ["nobody is in the household", []],
        ["no lead has a valid date", [lead(false), lead(false)]],
        ["only someone who is not a lead has one", [lead(false), other(true)]],
    ])("stops when %s", (_, members) => {
        expect(clearanceNeed(members, false)).toBe("stop");
    });

    it("needs the unnamed reviews closed when a lead with a valid date has only those left", () => {
        expect(clearanceNeed([lead(true), other(false)], false)).toBe("closeUnnamedReviews");
    });
});

describe("clearedStep", () => {
    const signed = { ...unpaid, contractSignedAt: at };
    const paidSigned = { ...paidByOrder, contractSignedAt: at };
    const converging: ProcessStatus[] = ["PENDING_BG_REVIEW", "PENDING_BG_CLEARANCE"];
    const stamped: ProcessStatus[] = ["PENDING_EXTERNAL_ACTION", "PENDING_PAYMENT"];
    const applications = [{ ...unpaid, contractSignedAt: null }, signed, { ...paidByOrder, contractSignedAt: null }, paidSigned];

    it.each([["PENDING_EXTERNAL_ACTION", true], ["PENDING_PAYMENT", false]] as const)("only stamps at %s", (status, advanceExternal) => {
        for (const app of applications) expect(clearedStep(status, app)).toEqual({ do: "stamp", advanceExternal });
    });

    it.each(statuses.filter((s) => !converging.includes(s) && !stamped.includes(s)))("moves nothing at %s, paid, signed or neither", (status) => {
        for (const app of applications) {
            expect(clearedStep(status, app)).toEqual({ do: "nothing" });
            expect(clearedStep(status, app, false)).toEqual({ do: "nothing" });
        }
    });

    describe.each(converging)("at %s", (status) => {
        it("waits, cleared, at the agreement step while unsigned, and never asks about the order", () => {
            expect(clearedStep(status, { ...unpaid, contractSignedAt: null })).toEqual({
                do: "awaitSignature", reason: "household qualifies on its people's checks; the agreement is unsigned",
            });
            expect(clearedStep(status, { ...paidByOrder, contractSignedAt: null })).toEqual({
                do: "awaitSignature", reason: "household qualifies on its people's checks; paid but the agreement is unsigned",
            });
        });

        it("asks whether the order that paid it is reversed before it activates", () => {
            expect(clearedStep(status, paidSigned)).toEqual({ do: "readReversal", shopifyOrderId: "order-1" });
            expect(clearedStep(status, paidSigned, true)).toEqual({ do: "converge", to: "PENDING_BG_CLEARANCE" });
            expect(clearedStep(status, paidSigned, false)).toEqual({ do: "converge", to: "ACTIVE" });
        });

        it("activates one paid without a store order", () => {
            expect(clearedStep(status, { paidAt: at, shopifyOrderId: null, contractSignedAt: at })).toEqual({ do: "converge", to: "ACTIVE" });
        });

        it("opens payment for an unpaid one, order id or not", () => {
            expect(clearedStep(status, signed)).toEqual({ do: "converge", to: "PENDING_PAYMENT" });
            expect(clearedStep(status, { ...signed, shopifyOrderId: "order-1" })).toEqual({ do: "converge", to: "PENDING_PAYMENT" });
        });
    });
});

describe("a block lifted in the same settle", () => {
    it("clears from the step it resumed to, not the BLOCKED one it was read at", () => {
        const app = { status: "BLOCKED" as const, paidAt: null, shopifyOrderId: null, contractSignedAt: at };
        const block = { reviewIds: [7], from: "PENDING_BG_CLEARANCE" };
        expect(blockStep(app, { block, recordedStillBlocked: 0, orderRead: false })).toEqual({ do: "resume", block });
        expect(clearanceNeed([{ isHouseholdLead: true, dateValid: true }], true)).toBe("clears");
        expect(clearedStep("PENDING_PAYMENT", app)).toEqual({ do: "stamp", advanceExternal: false });
        expect(clearedStep(app.status, app)).toEqual({ do: "nothing" });
    });
});
