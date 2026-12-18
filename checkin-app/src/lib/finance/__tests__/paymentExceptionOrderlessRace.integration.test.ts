/**
 * @jest-environment node
 */
/**
 * Two raises of one problem with no order, in flight together, leave one row and
 * one notice: the second waits on the first's lock and joins its row.
 */
import prisma from "@/lib/prisma";
import { recordPaymentException } from "@/lib/finance/reconcile/exceptions";

const PROCESS_ID = 900_000_000 + Math.floor(Math.random() * 1_000_000);

afterAll(async () => {
    await prisma.paymentException.deleteMany({ where: { processId: PROCESS_ID } });
});

test("a second raise while the first is uncommitted joins it", async () => {
    const ref = { processId: PROCESS_ID, reason: "orderless race" };
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let recorded!: () => void;
    const firstRecorded = new Promise<void>((r) => (recorded = r));

    const first = prisma.$transaction(async (tx) => {
        const notice = await recordPaymentException(tx, "ACTIVE_WITHOUT_PAYMENT", ref);
        recorded();
        await held;
        return notice;
    });
    await firstRecorded;
    const second = prisma.$transaction((tx) => recordPaymentException(tx, "ACTIVE_WITHOUT_PAYMENT", ref));
    await new Promise((r) => setTimeout(r, 300));
    release();

    const [a, b] = await Promise.all([first, second]);
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    expect(await prisma.paymentException.count({ where: { processId: PROCESS_ID } })).toBe(1);
});
