import type { TxClient } from "@/lib/db-client";
import type { ProgramParticipant } from "@/generated/prisma/client";
import { systemActor } from "@/lib/auditActor";
import { deleteAndReleaseHold, withdrawParticipant } from "@/lib/program/capacity";

jest.mock("@/lib/shopify/stock", () => ({
    changeProgramStockWith: async (_program: unknown, _reason: string, change: (tx: TxClient) => Promise<{ result: unknown }>) => {
        const { result } = await change(txStub);
        return { result, landed: true };
    },
}));

const row = { programId: 1, personId: 2, status: "ACTIVE", inventoryHeldAt: null, seatTakenWithoutSaleAt: null } as ProgramParticipant;
const auditCreate = jest.fn(async () => ({}));
const txStub = {
    $queryRaw: jest.fn(async () => [{ inventoryHeldAt: null }]),
    $queryRawUnsafe: jest.fn(async () => []),
    auditLog: { create: auditCreate },
    programParticipant: {
        findFirst: jest.fn(async () => row),
        findUnique: jest.fn(async () => row),
        delete: jest.fn(async () => row),
        updateMany: jest.fn(async () => ({ count: 1 })),
        findUniqueOrThrow: jest.fn(async () => ({ ...row, status: "WITHDRAWN" })),
    },
    program: { count: jest.fn(async () => 0), findUnique: jest.fn(async () => null) },
    rSVP: { deleteMany: jest.fn(async () => ({ count: 0 })) },
} as unknown as TxClient;

describe("participant exits write their audit inside the exit's transaction", () => {
    it.each([
        ["remove", () => deleteAndReleaseHold],
        ["withdraw", () => withdrawParticipant],
    ])("%s writes the audit row for the row it changed on the transaction client", async (_mode, exitFn) => {
        const record = jest.fn(() => ({ newData: { reason: "left" } }));

        await exitFn()(1, 2, {}, undefined, { audit: { actor: systemActor("cron:nightly"), record } });

        expect(record).toHaveBeenCalledWith(expect.objectContaining({ programId: 1, personId: 2 }));
        expect(auditCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ actorSystem: "cron:nightly", affectedEntityId: 2, newData: { reason: "left" } }) });
    });

    it.each([
        ["remove", () => deleteAndReleaseHold],
        ["withdraw", () => withdrawParticipant],
    ])("%s fails, and so rolls back, when its audit write fails", async (_mode, exitFn) => {
        auditCreate.mockRejectedValueOnce(new Error("audit write failed"));
        const audit = { actor: systemActor("cron:nightly"), record: () => ({}) };

        await expect(exitFn()(1, 2, {}, undefined, { audit })).rejects.toThrow("audit write failed");
    });
});
