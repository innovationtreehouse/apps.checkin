import prisma from "@/lib/prisma";
import { deliverEmail } from "@/lib/emailTransport";
import { postKeyed, providerKey } from "@/lib/emailOutbox";

jest.mock("@/lib/emailTransport", () => ({ deliverEmail: jest.fn() }));

const TAG = `outboxkey${Date.now()}`;
const KEY = `${TAG}-receipt-outcome-r1-receipt_rejected-uploader`;

const handOver = () => postKeyed({
    key: "receipt.rejected",
    to: `${TAG}@example.com`,
    ctx: { name: "Pat", receipt: "your receipt", retailer: "Acme", date: "October 2, 2026", actionLink: "https://example.org/receipts/r1" },
    about: `to the uploader of receipt ${TAG}`,
    idempotencyKey: KEY,
});

const cleanup = () => prisma.emailOutbox.deleteMany({ where: { idempotencyKey: { startsWith: TAG } } });

describe("postKeyed against the real database", () => {
    beforeEach(async () => {
        await cleanup();
        jest.mocked(deliverEmail).mockReset().mockResolvedValue({ outcome: "sent", messageId: "re_1" });
    });

    afterAll(cleanup);

    it("writes one row and sends it once when the same key is handed over twice, together or after the send", async () => {
        await Promise.all([handOver(), handOver()]);
        await handOver();

        const rows = await prisma.emailOutbox.findMany({ where: { idempotencyKey: KEY } });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ status: "SENT", attempts: 1, providerMessageId: "re_1" });
        expect(deliverEmail).toHaveBeenCalledTimes(1);
        expect(deliverEmail).toHaveBeenCalledWith(`${TAG}@example.com`, rows[0].subject, rows[0].html, expect.objectContaining({ idempotencyKey: providerKey(KEY, `${TAG}@example.com`) }));
    });
});
