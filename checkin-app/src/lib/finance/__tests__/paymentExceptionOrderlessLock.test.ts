/**
 * @jest-environment node
 */
/**
 * A payment problem with no order has no unique index behind it, so its raise
 * locks the problem's key first; a second raise then joins the first's row.
 */
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import type { DbClient } from "@/lib/db-client";
import { recordPaymentException } from "../reconcile/exceptions";

type Row = { id: number; status: string; severity: string; evidence: string | null; reason: string | null };

function fakeTx(existing: Row | null) {
    const tx = {
        $executeRaw: jest.fn().mockResolvedValue(0),
        paymentException: {
            findFirst: jest.fn().mockResolvedValue(existing),
            create: jest.fn().mockResolvedValue({ id: 9 }),
            update: jest.fn().mockResolvedValue({}),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
    };
    return { tx, client: tx as unknown as DbClient };
}

describe("recordPaymentException — a problem with no order", () => {
    it("locks the problem's key before it looks for the row", async () => {
        const { tx, client } = fakeTx(null);
        await recordPaymentException(client, "ACTIVE_WITHOUT_PAYMENT", { processId: 7, reason: "r" });
        const [sql, ...values] = tx.$executeRaw.mock.calls[0] as [string[], ...unknown[]];
        expect(sql.join("?")).toContain("pg_advisory_xact_lock");
        expect(values).toEqual(["ACTIVE_WITHOUT_PAYMENT|7||"]);
        expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.paymentException.findFirst.mock.invocationCallOrder[0]);
    });

    it("joins the row a concurrent raise made: no second row, no notice", async () => {
        const { tx, client } = fakeTx({ id: 1, status: "OPEN", severity: "WARN", evidence: null, reason: "r" });
        expect(await recordPaymentException(client, "ACTIVE_WITHOUT_PAYMENT", { programId: 3, personId: 4, reason: "r" })).toBeNull();
        expect(tx.paymentException.create).not.toHaveBeenCalled();
        expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual(["ACTIVE_WITHOUT_PAYMENT||3|4"]);
    });

    it("takes no lock for a problem on an order", async () => {
        const { tx, client } = fakeTx(null);
        await recordPaymentException(client, "UNMATCHED_ORDER", { shopifyOrderId: "900" });
        expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
});
