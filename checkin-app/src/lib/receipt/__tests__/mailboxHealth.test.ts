/**
 * @jest-environment node
 */
import { KindedError } from "@checkin/component-kit";
import { getReceiptMailboxHealth } from "../mailboxHealth";

const receiptMailboxConfig = jest.fn();
jest.mock("@/lib/receipt/mailboxConfig", () => ({ receiptMailboxConfig: () => receiptMailboxConfig() }));
const current = jest.fn();
jest.mock("@/lib/receipt/gmailToken", () => ({ gmailAccessToken: () => current }));
const recordSignInFailure = jest.fn();
const clearSignInFailure = jest.fn();
jest.mock("@/lib/signInFailures", () => ({
    recordSignInFailure: (...args: unknown[]) => recordSignInFailure(...args),
    clearSignInFailure: (...args: unknown[]) => clearSignInFailure(...args),
}));

const BOUND = { bound: true, functionName: "gmail-refresher", mailboxAddress: "receipts@example.com" };

beforeEach(() => {
    jest.clearAllMocks();
    receiptMailboxConfig.mockReturnValue(BOUND);
});

describe("receipt mailbox connection row", () => {
    it("is absent while intake is unbound", async () => {
        receiptMailboxConfig.mockReturnValue({ bound: false, refused: null });
        await expect(getReceiptMailboxHealth()).resolves.toEqual([]);
        expect(current).not.toHaveBeenCalled();
        expect(clearSignInFailure).toHaveBeenCalledWith("receipt-mailbox");
    });

    it("is connected when the refresher hands out a token, and never names it", async () => {
        current.mockResolvedValue("tok");
        await expect(getReceiptMailboxHealth()).resolves.toEqual([
            { id: "receipt-mailbox-connection", label: "Receipt mailbox connection", ok: true, detail: "Connected." },
        ]);
        expect(clearSignInFailure).toHaveBeenCalledWith("receipt-mailbox");
        expect(recordSignInFailure).not.toHaveBeenCalled();
    });

    it("records a failed refresh on the Problems list", async () => {
        const err = new KindedError("system", "Gmail token refresher gmail-refresher failed");
        current.mockRejectedValue(err);
        await getReceiptMailboxHealth();
        expect(recordSignInFailure).toHaveBeenCalledWith("receipt-mailbox", err);
        expect(clearSignInFailure).not.toHaveBeenCalled();
    });

    it("says it needs reconnecting by ops when the refresher answers reconsent-required", async () => {
        current.mockRejectedValue(new KindedError("connection", "The receipt mailbox needs reconnecting: its Gmail login was revoked. Ops reconnects it by re-running the Gmail consent."));
        const [row] = await getReceiptMailboxHealth();
        expect(row).toMatchObject({ ok: false, detail: expect.stringMatching(/needs reconnecting.*Ops reconnects/) });
    });

    it("says what ops must check when the refresher points at the wrong mailbox", async () => {
        const wrong = new KindedError("settings", "The receipt mailbox settings are wrong: the Gmail token refresher holds a different mailbox than RECEIPT_MAILBOX_ADDRESS. Ops checks which mailbox the consent was run for.");
        current.mockRejectedValue(wrong);
        const [row] = await getReceiptMailboxHealth();
        expect(row).toMatchObject({ ok: false, detail: wrong.message });
    });

    it("says the refresher failed on any other failure", async () => {
        current.mockRejectedValue(new KindedError("system", "Gmail token refresher gmail-refresher failed"));
        const [row] = await getReceiptMailboxHealth();
        expect(row).toMatchObject({ ok: false, detail: "Off: the token refresher failed (Gmail token refresher gmail-refresher failed)." });
    });
});
