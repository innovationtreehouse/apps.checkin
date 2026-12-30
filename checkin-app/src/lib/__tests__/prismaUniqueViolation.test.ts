import { uniqueViolationFields } from "@/lib/prismaUniqueViolation";

const adapterP2002 = (index: string, table?: string) => ({
    code: "P2002",
    meta: { table, driverAdapterError: { cause: { kind: "UniqueConstraintViolation", constraint: { index }, table } } },
});

describe("uniqueViolationFields", () => {
    it("returns undefined for anything but a P2002", () => {
        expect(uniqueViolationFields(new Error("x"))).toBeUndefined();
        expect(uniqueViolationFields({ code: "P2003" })).toBeUndefined();
    });

    it("reads one column from a Prisma-named index", () => {
        expect(uniqueViolationFields(adapterP2002("PresenceEvent_clientEventId_key", "PresenceEvent"))).toEqual(["clientEventId"]);
    });

    it("reads every column of a compound index", () => {
        expect(uniqueViolationFields(adapterP2002("Program_nameKey_appliesToYear_key", "Program"))).toEqual(["nameKey", "appliesToYear"]);
    });

    it("strips a snake_case table name", () => {
        expect(uniqueViolationFields(adapterP2002("email_outbox_dedupe_key", "email_outbox"))).toEqual(["dedupe"]);
    });

    it("maps a custom-named index to its columns", () => {
        expect(uniqueViolationFields(adapterP2002("Visit_one_open_per_participant", "Visit"))).toEqual(["personId"]);
        expect(uniqueViolationFields(adapterP2002("PaymentException_kind_order_person_key", "PaymentException")))
            .toEqual(["kind", "shopifyOrderId", "personId"]);
        expect(uniqueViolationFields(adapterP2002("BgAttestation_processId_reviewerId_subjectPersonId_key", "BackgroundCheckAttestation")))
            .toEqual(["processId", "reviewerId", "subjectPersonId"]);
        expect(uniqueViolationFields(adapterP2002("MembershipPayment_one_unrefunded_paying", "MembershipPayment"))).toEqual(["processId"]);
        expect(uniqueViolationFields(adapterP2002("PaymentPlanRequest_one_open", "PaymentPlanRequest"))).toEqual(["processId"]);
    });

    it("reads the store order from the payment row's unique order", () => {
        expect(uniqueViolationFields(adapterP2002("MembershipPayment_shopifyOrderId_key", "MembershipPayment"))).toEqual(["shopifyOrderId"]);
    });

    it("returns the index name when it cannot be parsed", () => {
        expect(uniqueViolationFields(adapterP2002("some_other_idx", "Thing"))).toEqual(["some_other_idx"]);
    });

    it("reads adapter fields parsed from the Key detail", () => {
        const err = { code: "P2002", meta: { driverAdapterError: { cause: { constraint: { fields: ['"email"'] } } } } };
        expect(uniqueViolationFields(err)).toEqual(["email"]);
    });

    it("reads meta.target", () => {
        expect(uniqueViolationFields({ code: "P2002", meta: { target: ["email"] } })).toEqual(["email"]);
        expect(uniqueViolationFields({ code: "P2002", meta: { target: "email" } })).toEqual(["email"]);
    });
});
