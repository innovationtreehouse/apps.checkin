import type { TxClient } from "@/lib/db-client";
import { activateByHand } from "../enrollmentCommands";

type Call = { model: string; method: string; args: unknown };

/**
 * A transaction client whose guarded write matches, whose engine read sees a held
 * pending place, and whose re-read returns `row`; records every call.
 */
function tx(row: { shopifyOrderId: string | null }, calls: Call[]): TxClient {
    const place = { programId: 7, personId: 3, status: "PENDING", inventoryHeldAt: new Date(), isPaymentPlanRequested: true, paymentPlanDeniedAt: null, ...row };
    const model = (name: string) => new Proxy({}, {
        get: (_t, method: string) => jest.fn(async (args: unknown) => {
            calls.push({ model: name, method, args });
            if (method === "updateMany" || method === "createMany") return { count: 1 };
            if (method === "findFirst" || method === "findUniqueOrThrow") return place;
            return { id: 1 };
        }),
    });
    return new Proxy({}, { get: (_t, key: string) => (key === "$queryRawUnsafe" ? async () => [] : model(key)) }) as unknown as TxClient;
}

const byHand = (shopifyOrderId: string | null) => () => ({ pendingSince: null, enrollmentBasis: shopifyOrderId ? "MATCHED_ORDER" as const : "OUTSIDE_PAYMENT" as const, shopifyOrderId });

describe("activateByHand", () => {
    it("records the seat a matched order spent", async () => {
        const calls: Call[] = [];
        await activateByHand(tx({ shopifyOrderId: "55" }, calls), { programId: 7, personId: 3 }, byHand("55"), 99, "");
        expect(calls.filter((c) => c.model === "programOrderSeat")).toEqual([
            { model: "programOrderSeat", method: "createMany", args: { data: [{ shopifyOrderId: "55", programId: 7, personId: 3 }], skipDuplicates: true } },
        ]);
    });

    it("records no seat for a place paid outside the store", async () => {
        const calls: Call[] = [];
        await activateByHand(tx({ shopifyOrderId: null }, calls), { programId: 7, personId: 3 }, byHand(null), 99, "");
        expect(calls.filter((c) => c.model === "programOrderSeat")).toEqual([]);
    });
});
