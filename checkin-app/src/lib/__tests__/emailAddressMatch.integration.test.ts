/**
 * @jest-environment node
 */
import prisma from "@/lib/prisma";
import { readdressUnsentEmails } from "@/lib/emailOutbox";
import { markListBounced } from "@/lib/emailRecipients";
import { snapshotBoardSettings } from "@/test-helpers/boardSettings";

const TAG = `addrmatch${Date.now()}`;
const JANE = `${TAG}.jane_doe@example.com`;
const NEAR = `${TAG}.janexdoe@example.com`;

describe("readdressUnsentEmails against the real database", () => {
    const cleanup = () => prisma.emailOutbox.deleteMany({ where: { idempotencyKey: { startsWith: TAG } } });
    const rows = async () => {
        const found = await prisma.emailOutbox.findMany({ where: { idempotencyKey: { startsWith: TAG } }, orderBy: { idempotencyKey: "asc" } });
        return found.map(({ recipient, status }) => ({ recipient, status }));
    };

    beforeEach(async () => {
        await cleanup();
        await prisma.emailOutbox.createMany({
            data: [JANE, JANE.replace("jane_doe", "Jane_Doe"), NEAR].map((recipient, i) => ({
                templateKey: "receipt.rejected", recipient, subject: "s", html: "h", about: TAG, idempotencyKey: `${TAG}-${i}`,
            })),
        });
    });

    afterAll(cleanup);

    it("moves the prior address's emails in any case, not those of one that differs where it has an underscore", async () => {
        const next = `${TAG}.new@example.com`;
        await readdressUnsentEmails(prisma, JANE, next);
        expect(await rows()).toEqual([
            { recipient: next, status: "PENDING" },
            { recipient: next, status: "PENDING" },
            { recipient: NEAR, status: "PENDING" },
        ]);
    });

    it("fails only the prior address's emails when there is no next one", async () => {
        await readdressUnsentEmails(prisma, JANE, null);
        expect(await rows()).toEqual([
            { recipient: "", status: "FAILED" },
            { recipient: "", status: "FAILED" },
            { recipient: NEAR, status: "PENDING" },
        ]);
    });
});

describe("markListBounced against the real database", () => {
    let restore: () => Promise<void>;
    beforeAll(async () => {
        restore = await snapshotBoardSettings();
    });
    afterAll(() => restore());

    it("marks the lists at that address in any case, not one that differs where it has an underscore", async () => {
        const data = {
            financeAlertEmailAddress: JANE, financeAlertEmailBouncedAt: null,
            boardEmailAddress: NEAR, boardEmailBouncedAt: null,
            sysadminEmailAddress: JANE.toUpperCase(), sysadminEmailBouncedAt: null,
            bgReviewerEmailAddress: null, bgReviewerEmailBouncedAt: null,
        };
        await prisma.boardSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
        const now = new Date("2026-12-14T12:00:00Z");

        await markListBounced(JANE, now);

        expect(await prisma.boardSettings.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
            financeAlertEmailBouncedAt: now, boardEmailBouncedAt: null, sysadminEmailBouncedAt: now, bgReviewerEmailBouncedAt: null,
        });
    });
});
