/**
 * @jest-environment node
 */
/**
 * A payment problem's reason is stored with the row and kept current while it is open,
 * but it never decides a reopen: only evidence does.
 */
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/membership/boardAlerts", () => ({ notifyBoardPaymentException: jest.fn() }));

import type { DbClient } from "@/lib/db-client";
import { recordPaymentException } from "../reconcile/exceptions";

type Row = { id: number; status: string; severity: string; evidence: string | null; reason: string | null };

function fakeDb(existing: Row | null) {
    const db = {
        paymentException: {
            findFirst: jest.fn().mockResolvedValue(existing),
            create: jest.fn().mockResolvedValue({ id: 9 }),
            update: jest.fn().mockResolvedValue({}),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
    };
    return { db, client: db as unknown as DbClient };
}

const open = (over: Partial<Row> = {}): Row => ({ id: 1, status: "OPEN", severity: "WARN", evidence: null, reason: null, ...over });

describe("recordPaymentException — reason", () => {
    it("stores the reason on a new row", async () => {
        const { db, client } = fakeDb(null);
        await recordPaymentException(client, "UNMATCHED_ORDER", { shopifyOrderId: "900", reason: "No checkout signature." });
        expect(db.paymentException.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reason: "No checkout signature." }) });
    });

    it("stores no reason when the raiser gives none", async () => {
        const { db, client } = fakeDb(null);
        await recordPaymentException(client, "REFUND", { shopifyOrderId: "900" });
        expect(db.paymentException.create).toHaveBeenCalledWith({ data: expect.objectContaining({ reason: null }) });
    });

    it("brings an open row's reason up to date without notifying", async () => {
        const { db, client } = fakeDb(open({ reason: "old" }));
        expect(await recordPaymentException(client, "UNMATCHED_ORDER", { shopifyOrderId: "900", reason: "new" })).toBeNull();
        expect(db.paymentException.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { evidence: null, reason: "new" } });
    });

    it("keeps the program of an open reversal, which one person can have in two programs on one order", async () => {
        const { db, client } = fakeDb(open({ reason: "old" }));
        await recordPaymentException(client, "REFUND", { shopifyOrderId: "900", programId: 8, personId: 41, reason: "new" });
        expect(db.paymentException.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { evidence: null, reason: "new" } });
    });

    it("keeps an open row's reason when the raiser gives none", async () => {
        const { db, client } = fakeDb(open({ reason: "kept" }));
        await recordPaymentException(client, "UNMATCHED_ORDER", { shopifyOrderId: "900" });
        expect(db.paymentException.update).not.toHaveBeenCalled();
    });

    it("never reopens a resolved row because its reason changed", async () => {
        const { db, client } = fakeDb(open({ status: "RESOLVED", evidence: "seats=2", reason: "old" }));
        expect(await recordPaymentException(client, "AMOUNT_MISMATCH", { shopifyOrderId: "900", evidence: "seats=2", reason: "new" })).toBeNull();
        expect(db.paymentException.updateMany).not.toHaveBeenCalled();
        expect(db.paymentException.update).not.toHaveBeenCalled();
    });

    it("keeps a resolved row resolved when only its dispute count falls, and stores the lower count", async () => {
        const stored = "refunded=0;disputes=2;cancelled=";
        const { db, client } = fakeDb(open({ status: "RESOLVED", evidence: stored }));
        expect(await recordPaymentException(client, "CHARGEBACK", { shopifyOrderId: "900", evidence: "refunded=0;disputes=1;cancelled=" })).toBeNull();
        expect(db.paymentException.updateMany).not.toHaveBeenCalled();
        expect(db.paymentException.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { evidence: "refunded=0;disputes=1;cancelled=" } });
    });

    it("reopens a resolved row when its dispute count rises", async () => {
        const { db, client } = fakeDb(open({ status: "RESOLVED", evidence: "refunded=0;disputes=1;cancelled=" }));
        expect(await recordPaymentException(client, "CHARGEBACK", { shopifyOrderId: "900", evidence: "refunded=0;disputes=2;cancelled=" })).not.toBeNull();
        expect(db.paymentException.updateMany).toHaveBeenCalled();
    });

    it("reopens a resolved row when the dispute count falls but another value changes", async () => {
        const { db, client } = fakeDb(open({ status: "RESOLVED", evidence: "refunded=0;disputes=3;cancelled=" }));
        expect(await recordPaymentException(client, "REFUND", { shopifyOrderId: "900", evidence: "refunded=500;disputes=0;cancelled=" })).not.toBeNull();
        expect(db.paymentException.updateMany).toHaveBeenCalled();
    });

    it("carries the new reason when new evidence reopens a resolved row", async () => {
        const { db, client } = fakeDb(open({ status: "RESOLVED", evidence: "seats=2", reason: "old" }));
        expect(await recordPaymentException(client, "AMOUNT_MISMATCH", { shopifyOrderId: "900", evidence: "seats=1", reason: "new" })).not.toBeNull();
        expect(db.paymentException.updateMany).toHaveBeenCalledWith({
            where: { id: 1, status: "RESOLVED", evidence: "seats=2" },
            data: expect.objectContaining({ status: "OPEN", evidence: "seats=1", reason: "new" }),
        });
    });
});
