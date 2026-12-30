import { ALL_STATUSES } from "@/lib/membership/lifecycle";
import { judgePlanAsk } from "@/lib/membership/rules/planAsk";

const waiting = { status: "PENDING_PAYMENT", isPaymentPlanRequested: false, scholarshipRequestKind: null } as const;
const requested = { ...waiting, isPaymentPlanRequested: true, scholarshipRequestKind: "PAYMENT_PLAN" } as const;
const notAwaiting = { act: "refuse", message: "This application is not awaiting payment" };

describe("judgePlanAsk", () => {
    it.each(ALL_STATUSES.filter((status) => status !== "PENDING_PAYMENT"))("refuses an application at %s, already requested or not", (status) => {
        expect(judgePlanAsk({ ...waiting, status }, "SCHOLARSHIP")).toEqual(notAwaiting);
        expect(judgePlanAsk({ ...requested, status }, "SCHOLARSHIP")).toEqual(notAwaiting);
        expect(judgePlanAsk({ ...requested, status }, null)).toEqual(notAwaiting);
    });

    it.each([
        ["no kind", requested, null],
        ["the same kind", requested, "PAYMENT_PLAN"],
        ["no kind where none is stored", { ...requested, scholarshipRequestKind: null }, null],
    ] as const)("does nothing for a repeat with %s", (_label, process, kind) => {
        expect(judgePlanAsk(process, kind)).toEqual({ act: "nothing" });
    });

    it.each([
        ["a different kind", requested],
        ["a kind where none is stored", { ...requested, scholarshipRequestKind: null }],
    ] as const)("corrects the kind for a repeat with %s", (_label, process) => {
        expect(judgePlanAsk(process, "SCHOLARSHIP")).toEqual({ act: "correct", kind: "SCHOLARSHIP" });
    });

    it.each([
        ["the kind asked for", null, "UNSURE", "UNSURE"],
        ["the kind asked for over a stored one", "PAYMENT_PLAN", "UNSURE", "UNSURE"],
        ["the stored kind when none is asked for", "PAYMENT_PLAN", null, "PAYMENT_PLAN"],
        ["no kind when none is asked for or stored", null, null, null],
    ] as const)("opens a first request with %s", (_label, stored, kind, requestKind) => {
        expect(judgePlanAsk({ ...waiting, scholarshipRequestKind: stored }, kind)).toEqual({ act: "open", requestKind });
    });
});
