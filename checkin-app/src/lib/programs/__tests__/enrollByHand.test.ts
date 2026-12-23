/**
 * @jest-environment node
 */
import type { TxClient } from "@/lib/db-client";
import * as mirror from "@/lib/shopifyRead/client";
import { enrollByHandIn, readMatchedOrder } from "../enrollByHand";

jest.mock("@/lib/shopifyRead/client", () => ({
    ...jest.requireActual("@/lib/shopifyRead/client"),
    isConfigured: jest.fn(),
    ordersByLegacyIds: jest.fn(),
    orderLines: jest.fn(),
}));

describe("readMatchedOrder", () => {
    it("refuses a hand match while the store's order records are not connected, reading none", async () => {
        jest.mocked(mirror.isConfigured).mockReturnValue(false);
        await expect(readMatchedOrder("55")).rejects.toMatchObject({
            status: 503,
            message: "The store's order records are not connected, so an order cannot be matched.",
        });
        expect(mirror.ordersByLegacyIds).not.toHaveBeenCalled();
    });
});

describe("enrollByHandIn", () => {
    const PROGRAM = { id: 7, maxParticipants: 10, shopifyVariantId: "v1", claimantShopifyVariantId: null, startAt: new Date("2027-03-01"), offSaleAt: null, saleEndedAt: null };
    const paid = { programId: 7, personId: 3, status: "ACTIVE", inventoryHeldAt: null, feeHelpRequest: "NONE", isPaymentPlanRequested: false, shopifyOrderId: "55" };

    type Place = { status: string; inventoryHeldAt: Date | null };
    type PlaceFilter = { status?: string; inventoryHeldAt?: null | { not: null } };
    const matches = (place: Place, { status, inventoryHeldAt }: PlaceFilter) =>
        (status === undefined || status === place.status)
        && (inventoryHeldAt === undefined || (inventoryHeldAt === null) === (place.inventoryHeldAt === null));

    /** A transaction client holding `place`: an update lands only on a row with the status and the seat hold it asks for. Records every write that lands. */
    function txWith(place: Place | null, writes: string[]): TxClient {
        const model = (name: string) => new Proxy({}, {
            get: (_t, method: string) => async (args: { where?: { AND?: PlaceFilter[] } }) => {
                if (method.startsWith("find")) return place;
                if (method === "updateMany") {
                    const count = place && (args.where?.AND ?? []).every((w) => matches(place, w)) ? 1 : 0;
                    if (count) writes.push(`${name}.${method}`);
                    return { count };
                }
                writes.push(`${name}.${method}`);
                return {};
            },
        });
        return new Proxy({}, { get: (_t, key: string) => (key === "$queryRawUnsafe" ? async () => [] : model(key)) }) as unknown as TxClient;
    }

    it.each([
        ["paid", paid],
        ["removed", null],
    ])("refuses a claim that was %s meanwhile, writing nothing", async (_how, place) => {
        const writes: string[] = [];
        await expect(enrollByHandIn(txWith(place, writes), PROGRAM, 3, "OUTSIDE_PAYMENT", null, 99, "", new Date("2026-12-08"))).rejects.toMatchObject({
            status: 409,
            message: "This place is no longer unpaid. Reload and try again.",
        });
        expect(writes).toEqual([]);
    });

    it("activates a claim that is still unpaid", async () => {
        const writes: string[] = [];
        const unpaid = { ...paid, status: "PENDING", shopifyOrderId: null };
        const { delta } = await enrollByHandIn(txWith(unpaid, writes), PROGRAM, 3, "OUTSIDE_PAYMENT", null, 99, "", new Date("2026-12-08"));
        expect(writes).toContain("programParticipant.updateMany");
        // The place held no seat, so its seat comes off sale now.
        expect(delta).toBe(-1);
    });
});
