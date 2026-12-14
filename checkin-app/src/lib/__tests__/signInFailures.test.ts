/**
 * @jest-environment node
 */
import { KindedError } from "@checkin/component-kit";
import prisma from "@/lib/prisma";
import { clearSignInFailure, recordSignInFailure, signInFailureItems } from "../signInFailures";

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: { signInFailure: { upsert: jest.fn(), deleteMany: jest.fn(), findMany: jest.fn() } },
}));

const table = jest.mocked(prisma.signInFailure);
const since = new Date("2026-12-01T03:00:00Z");

beforeEach(() => jest.clearAllMocks());

describe("signInFailureItems", () => {
    it("lists nothing while every sign-in refreshes", async () => {
        table.findMany.mockResolvedValue([]);
        await expect(signInFailureItems()).resolves.toEqual([]);
    });

    it("lists a QuickBooks sign-in that can't be refreshed, saying posting stopped and Finance reconnects it", async () => {
        table.findMany.mockResolvedValue([{ signIn: "quickbooks", reason: null, failingSince: since }]);
        const [item] = await signInFailureItems();
        expect(item).toEqual({
            id: "quickbooks",
            step: "sign-in refresh",
            href: "/system-status/health",
            failedAt: since,
            alert: true,
            detail: "QuickBooks sign-in can't be refreshed, so nothing is posted to QuickBooks. Its login was revoked. Finance reconnects it by re-running the QuickBooks consent. System Status shows the refresher's latest answer",
        });
    });

    it("lists a receipts mailbox sign-in that can't be refreshed with the refresher's failure, saying mailed receipts are not read", async () => {
        table.findMany.mockResolvedValue([{ signIn: "receipt-mailbox", reason: "Gmail token refresher gmail-fn failed", failingSince: since }]);
        const [item] = await signInFailureItems();
        expect(item).toMatchObject({ id: "receipt-mailbox", failedAt: since, alert: true });
        expect(item.detail).toBe(
            "Receipts mailbox sign-in can't be refreshed, so mailed receipts are not read. Gmail token refresher gmail-fn failed. Ops reconnects it by re-running the Gmail consent. System Status shows the refresher's latest answer",
        );
    });

    it("skips a row naming no sign-in it knows", async () => {
        table.findMany.mockResolvedValue([{ signIn: "retired", reason: null, failingSince: since }]);
        await expect(signInFailureItems()).resolves.toEqual([]);
    });
});

describe("recording a refresh", () => {
    it("keeps when the failures began, storing no reason for a revoked login", async () => {
        await recordSignInFailure("quickbooks", new KindedError("connection", "QuickBooks needs reconnecting"));
        expect(table.upsert).toHaveBeenCalledWith({ where: { signIn: "quickbooks" }, create: { signIn: "quickbooks", reason: null }, update: { reason: null } });
    });

    it("stores any other failure's message", async () => {
        await recordSignInFailure("receipt-mailbox", new KindedError("system", "Gmail token refresher gmail-fn failed"));
        expect(table.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { reason: "Gmail token refresher gmail-fn failed" } }));
    });

    it("clears the failure once it refreshes", async () => {
        await clearSignInFailure("quickbooks");
        expect(table.deleteMany).toHaveBeenCalledWith({ where: { signIn: "quickbooks" } });
    });

    it("never throws when the table can't be written", async () => {
        jest.spyOn(console, "error").mockImplementation(() => {});
        table.upsert.mockRejectedValue(new Error("db down"));
        table.deleteMany.mockRejectedValue(new Error("db down"));
        await expect(recordSignInFailure("quickbooks", new Error("x"))).resolves.toBeUndefined();
        await expect(clearSignInFailure("quickbooks")).resolves.toBeUndefined();
    });
});
