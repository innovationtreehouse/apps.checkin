/** @jest-environment node */
import type { Delivery } from "@/lib/emailTransport";

type OutboxRow = {
    id: number;
    templateKey: string;
    recipient: string;
    list: string | null;
    recipientPersonId: number | null;
    subject: string;
    html: string;
    headers: Record<string, string> | null;
    about: string;
    idempotencyKey: string;
    status: string;
    attempts: number;
    claimedAt: Date | null;
    firstFailedAt: Date | null;
    failureReason: string | null;
    providerMessageId: string | null;
    sentAt: Date | null;
    dismissedAt: Date | null;
    autoRetryBy: Date | null;
    createdAt: Date;
};

type Where = Record<string, unknown>;

const isDate = (v: unknown): v is Date => v instanceof Date;
const same = (a: unknown, b: unknown): boolean => (isDate(a) && isDate(b) ? a.getTime() === b.getTime() : a === b);

function matches(row: OutboxRow, where: Where): boolean {
    return Object.entries(where).every(([key, cond]) => {
        if (key === "AND") return (cond as Where[]).every((w) => matches(row, w));
        if (key === "OR") return (cond as Where[]).some((w) => matches(row, w));
        const value = row[key as keyof OutboxRow];
        if (cond !== null && typeof cond === "object" && !isDate(cond)) {
            const c = cond as { in?: unknown[]; lt?: Date; lte?: Date; gt?: Date; equals?: string; mode?: string };
            if (c.equals !== undefined) return typeof value === "string" && (c.mode === "insensitive" ? value.toLowerCase() === c.equals.toLowerCase() : value === c.equals);
            if (c.in) return c.in.some((x) => same(x, value));
            if (c.lt) return isDate(value) && value.getTime() < c.lt.getTime();
            if (c.lte) return isDate(value) && value.getTime() <= c.lte.getTime();
            if (c.gt) return isDate(value) && value.getTime() > c.gt.getTime();
        }
        return same(value, cond);
    });
}

function apply(row: OutboxRow, data: Record<string, unknown>): void {
    for (const [key, v] of Object.entries(data)) {
        const target = row as unknown as Record<string, unknown>;
        target[key] = v !== null && typeof v === "object" && "increment" in v ? (target[key] as number) + (v as { increment: number }).increment : v;
    }
}

let rows: OutboxRow[] = [];
let nextId = 1;
let boardAddress: string | null = "board@example.org";
let boardBouncedAt: Date | null = null;
let financeAddress: string | null = "finance@example.org";
const people: Record<number, { name: string; email: string | null }> = {
    5: { name: "Pat Lee", email: "pat@example.org" },
    6: { name: "Sam Roe", email: null },
};

const outbox = {
    create: jest.fn(async ({ data }: { data: Partial<OutboxRow> }) => {
        const row: OutboxRow = {
            id: nextId++, list: null, recipientPersonId: null, status: "PENDING", attempts: 0, claimedAt: null, firstFailedAt: null, failureReason: null,
            providerMessageId: null, sentAt: null, dismissedAt: null, autoRetryBy: null, createdAt: new Date(), templateKey: "", recipient: "", subject: "",
            html: "", headers: null, about: "", idempotencyKey: "", ...data,
        };
        rows.push(row);
        return { id: row.id };
    }),
    createMany: jest.fn(async ({ data, skipDuplicates }: { data: Partial<OutboxRow>[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const d of data) {
            if (skipDuplicates && rows.some((r) => r.idempotencyKey === d.idempotencyKey)) continue;
            await outbox.create({ data: d });
            count++;
        }
        return { count };
    }),
    update: jest.fn(async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error("not found");
        apply(row, data);
        return row;
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
        const hit = rows.filter((r) => matches(r, where));
        hit.forEach((r) => apply(r, data));
        return { count: hit.length };
    }),
    deleteMany: jest.fn(async ({ where }: { where: Where }) => {
        const before = rows.length;
        rows = rows.filter((r) => !matches(r, where));
        return { count: before - rows.length };
    }),
    findMany: jest.fn(async ({ where }: { where: Where }) => rows.filter((r) => matches(r, where)).map((r) => ({ ...r }))),
    findFirst: jest.fn(async ({ where }: { where: Where }) => {
        const row = rows.find((r) => matches(r, where));
        return row ? { ...row } : null;
    }),
    findUniqueOrThrow: jest.fn(async ({ where }: { where: Where }) => {
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error("not found");
        return { ...row };
    }),
};

const mockPrisma = {
    emailOutbox: outbox,
    emailTemplate: { findUnique: jest.fn(async () => null) },
    boardSettings: { findUnique: jest.fn(async () => ({ boardEmailAddress: boardAddress, boardEmailBouncedAt: boardBouncedAt, financeAlertEmailAddress: financeAddress })) },
    person: {
        findMany: jest.fn(async () => [{ email: "lead@example.org" }, { email: "LEAD@example.org" }, { email: "other@example.org" }]),
        findUnique: jest.fn(async ({ where }: { where: { id: number } }) => people[where.id] ?? null),
    },
    household: { findUnique: jest.fn(async () => ({ name: "Smith" })) },
};

jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    get default() {
        return mockPrisma;
    },
}));

const mockDeliver = jest.fn<Promise<Delivery>, [string, string, string, { idempotencyKey?: string; logFailures?: boolean }]>();
jest.mock("@/lib/emailTransport", () => ({
    deliverEmail: (...args: [string, string, string, { idempotencyKey?: string; logFailures?: boolean }]) => mockDeliver(...args),
}));

const mockLoggerError = jest.fn();
jest.mock("@/lib/logger", () => ({
    logger: { error: (...a: unknown[]) => mockLoggerError(...a), info: jest.fn(), warn: jest.fn() },
    logBackendError: jest.fn(),
}));

import {
    deliverOutbox,
    dismissOutboxEmail,
    emailListDecision,
    enqueueKeyed,
    enqueueTemplated,
    enqueueToEach,
    enqueueToHouseholdLeads,
    enqueueToList,
    enqueueToPerson,
    FAILED_STEP,
    outboxStatesByKey,
    outboxStuckItems,
    postKeyed,
    postToList,
    providerKey,
    readdressUnsentEmails,
    retryDueEmails,
    retryOutboxEmail,
    sweepEmailOutbox,
    UNCONFIRMED_STEP,
    withdrawOutbox,
} from "@/lib/emailOutbox";
import type { TxClient } from "@/lib/db-client";
import type { SealedClient } from "@/lib/lifecycle/sealed";

const db = mockPrisma as unknown as SealedClient;
const MIN = 60 * 1000;
const ctx = { actionLink: "https://example.org/membership" };

const enqueue = () => enqueueTemplated(db, "membership.paymentOpen", "lead@example.org", ctx, "Payment-open email to the Smith household leads");
const row = (id: number) => rows.find((r) => r.id === id)!;

beforeEach(() => {
    rows = [];
    nextId = 1;
    boardAddress = "board@example.org";
    boardBouncedAt = null;
    financeAddress = "finance@example.org";
    people[5] = { name: "Pat Lee", email: "pat@example.org" };
    people[6] = { name: "Sam Roe", email: null };
    mockDeliver.mockReset();
    mockLoggerError.mockReset();
});

describe("enqueue and send", () => {
    it("writes the rendered email pending, then sends it once under its idempotency key and records the answer", async () => {
        const id = await enqueue();
        const written = row(id);
        expect(written).toMatchObject({ status: "PENDING", recipient: "lead@example.org", templateKey: "membership.paymentOpen", claimedAt: null });
        expect(written.subject).toMatch(/pay your membership fee/);
        expect(written.html).toContain("https://example.org/membership");
        expect(written.idempotencyKey.length).toBeLessThanOrEqual(256);

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await deliverOutbox([id]);
        await deliverOutbox([id]);

        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(mockDeliver).toHaveBeenCalledWith("lead@example.org", written.subject, written.html, { idempotencyKey: providerKey(written.idempotencyKey, "lead@example.org"), logFailures: false });
        expect(row(id)).toMatchObject({ status: "SENT", providerMessageId: "re_1", attempts: 1, claimedAt: null });
    });

    it("records a failure with its reason and first failure time, and never sends it again on its own", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "Invalid `to` field" });
        await deliverOutbox([id]);
        expect(row(id)).toMatchObject({ status: "FAILED", failureReason: "Invalid `to` field", claimedAt: null });
        expect(row(id).firstFailedAt).toBeInstanceOf(Date);

        await deliverOutbox([id]);
        await sweepEmailOutbox();
        expect(mockDeliver).toHaveBeenCalledTimes(1);
    });

    it("still sends the rows after one whose send throws", async () => {
        const [broken, next] = [await enqueue(), await enqueue()];
        outbox.findUniqueOrThrow.mockRejectedValueOnce(new Error("connection lost"));
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });

        await deliverOutbox([broken, next]);

        expect(row(broken).status).toBe("PENDING");
        expect(row(next).status).toBe("SENT");
        expect(mockLoggerError).toHaveBeenCalledTimes(1);
    });

    it("leaves an email to an address the mail provider flagged as a stuck item with the reason, unsent", async () => {
        const id = await enqueue();
        const reason = "The mail provider reported this address as bounced or marked as spam";
        mockDeliver.mockResolvedValue({ outcome: "undeliverable", reason });
        await deliverOutbox([id]);

        expect(row(id)).toMatchObject({ status: "FAILED", failureReason: reason, claimedAt: null });
        const [item] = await outboxStuckItems();
        expect(item).toMatchObject({ id: String(id), step: FAILED_STEP });
        expect(item.detail).toContain(reason);
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });
    });

    it("marks a send Resend says is still in flight (409 concurrent_idempotent_requests) unconfirmed", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "in_flight" });
        await deliverOutbox([id]);
        expect(row(id).status).toBe("UNCONFIRMED");
    });

    it("logs a reused key with a different body (409 invalid_idempotent_request) as a bug and leaves the row failed", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "body_mismatch", reason: "Same idempotency key used with a different request payload" });
        await deliverOutbox([id]);
        expect(row(id).status).toBe("FAILED");
        expect(mockLoggerError).toHaveBeenCalledWith(expect.stringContaining("different body"));
    });

    it("writes one row per lead address, named for the household", async () => {
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: null });
        await deliverOutbox(await enqueueToHouseholdLeads(db, 7, "membership.welcome", ctx));
        expect(rows.map((r) => r.recipient)).toEqual(["lead@example.org", "other@example.org"]);
        expect(rows[0].about).toBe("Welcome email to the Smith household leads");
        expect(rows.every((r) => r.status === "SENT")).toBe(true);
    });

    it("withdraws a row no send has taken, and leaves one a send already claimed", async () => {
        const unsent = await enqueue();
        const claimed = await enqueue();
        row(claimed).claimedAt = new Date();
        await withdrawOutbox([unsent, claimed]);
        expect(rows.map((r) => r.id)).toEqual([claimed]);
    });

    it("writes the row in the caller's transaction client", async () => {
        const tx = mockPrisma as unknown as TxClient;
        const id = await enqueueToList(tx, "board", "board.paidReject", { processId: "318", actionLink: "https://example.org" });
        expect(row(id)).toMatchObject({ recipient: "board@example.org", list: "board", about: "Paid-application-blocked email to the Board address", status: "PENDING" });
    });

    it("keeps one row per key for a keyed list alert, and sends it once", async () => {
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_k" });
        const alert = () => postToList("board", "board.paidReject", { processId: "318", actionLink: "https://example.org" }, "k-1");
        await alert();
        await alert();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ idempotencyKey: "k-1", status: "SENT" });
        expect(mockDeliver).toHaveBeenCalledTimes(1);
    });
});

describe("an email to a person about a change", () => {
    const notice = (personId: number) => ({
        personId,
        key: "role.granted" as const,
        ctx: (name: string) => ({ name, role: "Keyholder" }),
        change: "Keyholder granted",
        idempotencyKey: `role-change:${personId}`,
    });
    const stuck = async () => (await outboxStuckItems()).map((i) => i.detail);

    it("writes it to the person's address, named for them and the change, and keeps one row per key", async () => {
        const id = await enqueueToPerson(db, notice(5));
        expect(await enqueueToPerson(db, notice(5))).toBe(id);
        expect(rows).toHaveLength(1);
        expect(row(id)).toMatchObject({ status: "PENDING", recipient: "pat@example.org", about: "Role-granted email to Pat Lee: Keyholder granted", idempotencyKey: "role-change:5" });
        expect(row(id).html).toContain("Pat Lee");
    });

    it("is a stuck item when the send fails, and Retry sends it once under the same key", async () => {
        const id = await enqueueToPerson(db, notice(5));
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "Invalid `to` field" });
        await deliverOutbox([id]);
        expect(await stuck()).toEqual([expect.stringMatching(/^Role-granted email to Pat Lee: Keyholder granted\. Invalid `to` field/)]);

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 404 });
        await deliverOutbox([id]);
        await sweepEmailOutbox();
        expect(mockDeliver).toHaveBeenCalledTimes(2);
        expect(mockDeliver.mock.calls.map(([, , , o]) => o.idempotencyKey)).toEqual([providerKey("role-change:5", "pat@example.org"), providerKey("role-change:5", "pat@example.org")]);
        expect(await stuck()).toEqual([]);
    });

    it("is a stuck item naming the person and the change when their address bounced", async () => {
        const id = await enqueueToPerson(db, notice(5));
        mockDeliver.mockResolvedValue({ outcome: "undeliverable", reason: "The address bounced" });
        await deliverOutbox([id]);
        expect(await stuck()).toEqual([expect.stringMatching(/^Role-granted email to Pat Lee: Keyholder granted\. The address bounced/)]);
    });

    it("is a stuck item naming the person and the change when they have no address, sent by Retry once they have one", async () => {
        const id = await enqueueToPerson(db, notice(6));
        expect(row(id)).toMatchObject({ status: "FAILED", recipient: "", recipientPersonId: 6 });
        expect(await stuck()).toEqual([expect.stringMatching(/^Role-granted email to Sam Roe: Keyholder granted\. The person this email is for has no email address on file/)]);

        await deliverOutbox([id]);
        await sweepEmailOutbox();
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });
        expect(mockDeliver).not.toHaveBeenCalled();

        people[6].email = "sam@example.org";
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(mockDeliver).toHaveBeenCalledWith("sam@example.org", row(id).subject, row(id).html, { idempotencyKey: providerKey("role-change:6", "sam@example.org"), logFailures: false });
        expect(row(id)).toMatchObject({ status: "SENT", recipient: "sam@example.org" });
    });

    it("sends to the address the person has when it goes, not the one they had when it was written", async () => {
        const id = await enqueueToPerson(db, notice(5));
        people[5].email = "pat.new@example.org";
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await deliverOutbox([id]);
        expect(mockDeliver.mock.calls[0][0]).toBe("pat.new@example.org");
    });
});

describe("a library's hand-over", () => {
    const handOver = () => postKeyed({
        key: "receipt.mailRefused",
        to: "pat@example.org",
        ctx: { when: "October 27, 2026" },
        about: "for the email received October 27, 2026",
        idempotencyKey: "receipt-mail-m1.refusalSentAt",
        headers: { "Auto-Submitted": "auto-replied" },
        appendix: "big.pdf: it is over the 10 MB limit",
    });

    it("writes the email under the library's key, with its headers and fixed text, and sends it with them", async () => {
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await handOver();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            idempotencyKey: "receipt-mail-m1.refusalSentAt",
            about: "Mailed-receipt refusal email for the email received October 27, 2026",
            headers: { "Auto-Submitted": "auto-replied" },
            status: "SENT",
        });
        expect(rows[0].html).toContain("over the 10 MB limit");
        expect(mockDeliver).toHaveBeenCalledWith("pat@example.org", rows[0].subject, rows[0].html, {
            headers: { "Auto-Submitted": "auto-replied" },
            idempotencyKey: providerKey("receipt-mail-m1.refusalSentAt", "pat@example.org"),
            logFailures: false,
        });
    });

    it("writes and sends nothing more when the same key is handed over again", async () => {
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await handOver();
        await handOver();
        expect(rows).toHaveLength(1);
        expect(mockDeliver).toHaveBeenCalledTimes(1);
    });

    it("leaves a failed copy stuck when it is handed over again, for a person's Retry", async () => {
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "rate limited" });
        await handOver();
        await handOver();
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(rows[0].status).toBe("FAILED");
    });

    it("sends a copy written by an earlier hand-over that no send took", async () => {
        await outbox.create({ data: { idempotencyKey: "receipt-mail-m1.refusalSentAt", recipient: "pat@example.org", subject: "s", html: "h" } });
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_2" });
        await handOver();
        expect(rows).toHaveLength(1);
        expect(mockDeliver).toHaveBeenCalledWith("pat@example.org", "s", "h", expect.anything());
        expect(rows[0].status).toBe("SENT");
    });
});

describe("an email under a key its caller fixes", () => {
    const write = () => enqueueKeyed(mockPrisma as unknown as TxClient, {
        key: "outreach.opening",
        to: "lee@example.org",
        ctx: { name: "Lee", deadline: "2027-08-01", actionLink: "https://example.org/membership" },
        about: "to Lee",
        idempotencyKey: "outreach-item-7",
    });

    it("writes it pending in the caller's client, named for its recipient, and keeps the row when written again", async () => {
        const id = await write();
        expect(row(id)).toMatchObject({ status: "PENDING", recipient: "lee@example.org", about: "Renewal-opening outreach email to Lee", idempotencyKey: "outreach-item-7" });
        expect(await write()).toBe(id);
        expect(rows).toHaveLength(1);
        expect(mockDeliver).not.toHaveBeenCalled();
    });

    it("is never sent twice once retried from the Problems list, whatever writes or sends it again", async () => {
        mockDeliver.mockResolvedValueOnce({ outcome: "failed", reason: "rate limited" });
        const id = await write();
        await deliverOutbox([id]);
        expect(row(id).status).toBe("FAILED");

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_1" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });
        await deliverOutbox([await write()]);
        await sweepEmailOutbox();

        expect(mockDeliver.mock.calls.map(([to, , , opts]) => [to, opts.idempotencyKey])).toEqual([
            ["lee@example.org", providerKey("outreach-item-7", "lee@example.org")],
            ["lee@example.org", providerKey("outreach-item-7", "lee@example.org")],
        ]);
        expect(row(id).status).toBe("SENT");
    });
});

describe("states by key", () => {
    const at = (status: string, claimedAt: Date | null = null) => outbox.create({ data: { idempotencyKey: `k-${nextId}`, status, claimedAt } });

    it("reads each row as sending, sent, stuck or dismissed, a claim with no answer for 15 minutes as stuck, and leaves out a key with no row", async () => {
        const now = new Date();
        await at("PENDING");
        await at("PENDING", new Date(now.getTime() - 5 * MIN));
        await at("PENDING", new Date(now.getTime() - 16 * MIN));
        await at("SENT");
        await at("FAILED");
        await at("UNCONFIRMED");
        await at("DISMISSED");
        const states = await outboxStatesByKey(["k-1", "k-2", "k-3", "k-4", "k-5", "k-6", "k-7", "k-none"], now);
        expect(Object.fromEntries(states)).toEqual({
            "k-1": "sending", "k-2": "sending", "k-3": "stuck", "k-4": "sent", "k-5": "stuck", "k-6": "stuck", "k-7": "dismissed",
        });
    });

    it("reads nothing for no keys", async () => {
        outbox.findMany.mockClear();
        expect((await outboxStatesByKey([])).size).toBe(0);
        expect(outbox.findMany).not.toHaveBeenCalled();
    });
});

describe("an alert to a role list", () => {
    const alert = () => postToList("finance", "finance.bucketClassUnusable", { bucketName: "Robotics", issue: "Robotics's Class is inactive.", actionLink: "https://example.org/budgets" });

    it("resolves once written; a failed send is a stuck item with its error and when it first failed", async () => {
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "Resend is down" });
        await expect(alert()).resolves.toBeUndefined();

        expect(rows[0]).toMatchObject({ recipient: "finance@example.org", list: "finance", status: "FAILED", failureReason: "Resend is down" });
        expect(await outboxStuckItems()).toEqual([expect.objectContaining({
            id: "1",
            step: FAILED_STEP,
            failedAt: rows[0].firstFailedAt,
            detail: "Budget bucket Class alert to the finance alert address. Resend is down",
        })]);
    });

    it("is sent once by Retry, and never again by a later send or the sweep", async () => {
        mockDeliver.mockResolvedValueOnce({ outcome: "failed", reason: "Resend is down" });
        await alert();
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_9" });

        await retryOutboxEmail({ id: "1", step: FAILED_STEP });
        await deliverOutbox([1]);
        await sweepEmailOutbox();

        expect(mockDeliver).toHaveBeenCalledTimes(2);
        expect(mockDeliver.mock.calls[1][3].idempotencyKey).toBe(mockDeliver.mock.calls[0][3].idempotencyKey);
        expect(rows).toHaveLength(1);
        expect(rows[0].status).toBe("SENT");
        expect(await outboxStuckItems()).toEqual([]);
    });

    it("rejects, sending nothing, when the row cannot be written", async () => {
        outbox.create.mockRejectedValueOnce(new Error("db down"));
        await expect(alert()).rejects.toThrow("db down");
        expect(mockDeliver).not.toHaveBeenCalled();
    });
});

describe("an email to a list of addresses", () => {
    it("writes one row per address, named for whom it is to", async () => {
        const ids = await enqueueToEach(db, ["a@example.org", "b@example.org"], "participant.pendingWarning.day6", { programName: "Robotics" }, "the household of Sam for Robotics");
        expect(ids).toEqual([1, 2]);
        expect(rows.map((r) => [r.recipient, r.about, r.status])).toEqual([
            ["a@example.org", "Unpaid-place day-6 warning to the household of Sam for Robotics", "PENDING"],
            ["b@example.org", "Unpaid-place day-6 warning to the household of Sam for Robotics", "PENDING"],
        ]);
    });

    it("under one idempotency key, writes each address once however often it is called", async () => {
        const write = () => enqueueToEach(db, ["a@example.org", "b@example.org"], "participant.pendingWarning.day6", { programName: "Robotics" }, "the household of Sam for Robotics", "warn:1");
        const first = await write();
        expect(await write()).toEqual(first);
        expect(rows).toHaveLength(2);
        expect(new Set(rows.map((r) => r.idempotencyKey)).size).toBe(2);
    });
});

describe("an unset list", () => {
    it("writes the email failed, and Retry sends it once the address is set", async () => {
        boardAddress = null;
        await emailListDecision("board", "board.notRenewing", { householdName: "Smith", personName: "Sam Smith", year: "2027-2028", actionLink: "https://example.org" });
        expect(mockDeliver).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ status: "FAILED", recipient: "", failureReason: "The Board address is not set (Settings → Email)" });

        await expect(retryOutboxEmail({ id: "1", step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });

        boardAddress = "board@example.org";
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_2" });
        await retryOutboxEmail({ id: "1", step: FAILED_STEP });
        expect(mockDeliver).toHaveBeenCalledWith("board@example.org", expect.any(String), expect.any(String), expect.anything());
        expect(rows[0].status).toBe("SENT");
    });

    it("writes a finance alert failed, naming the finance alert address, and sends it to no other list", async () => {
        financeAddress = null;
        await postToList("finance", "finance.expensePaymentAccount", { accountId: "35", accountKind: "a Expense account", actionLink: "https://example.org/books-map" });
        expect(mockDeliver).not.toHaveBeenCalled();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ status: "FAILED", list: "finance", recipient: "", failureReason: "The finance alert address is not set (Settings → Email)" });
    });
});

describe("an unset finance alert address", () => {
    it.each([[null], ["  "]])("sends a finance alert to no one, the Board included, and lists it on Problems naming the missing address (%p)", async (address) => {
        financeAddress = address;
        await postToList("finance", "finance.bucketClassUnusable", { bucketName: "Robotics", issue: "Robotics's Class is inactive.", actionLink: "https://example.org/budgets" });
        await sweepEmailOutbox();

        expect(mockDeliver).not.toHaveBeenCalled();
        expect(await outboxStuckItems()).toEqual([expect.objectContaining({
            detail: "Budget bucket Class alert to the finance alert address. The finance alert address is not set (Settings → Email)",
        })]);
    });
});

describe("a bounced list", () => {
    const notRenewing = () => emailListDecision("board", "board.notRenewing", { householdName: "Smith", personName: "Sam Smith", year: "2027-2028", actionLink: "https://example.org" });

    it("writes the email stuck and unsent; Retry re-reads the address and sends once the address is saved again", async () => {
        boardBouncedAt = new Date();
        await notRenewing();
        expect(mockDeliver).not.toHaveBeenCalled();
        expect(rows[0]).toMatchObject({ status: "FAILED", recipient: "", failureReason: "The Board address bounced (Settings → Email)" });
        expect(await outboxStuckItems()).toEqual([expect.objectContaining({ detail: "Not-renewing email to the Board address. The Board address bounced (Settings → Email)" })]);

        await expect(retryOutboxEmail({ id: "1", step: FAILED_STEP })).rejects.toMatchObject({ status: 409, message: "The Board address bounced (Settings → Email)" });
        expect(mockDeliver).not.toHaveBeenCalled();
        await sweepEmailOutbox();
        expect(mockDeliver).not.toHaveBeenCalled();

        boardBouncedAt = null;
        boardAddress = "board-new@example.org";
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_3" });
        await retryOutboxEmail({ id: "1", step: FAILED_STEP });
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(mockDeliver).toHaveBeenCalledWith("board-new@example.org", expect.any(String), expect.any(String), expect.anything());
        expect(rows[0].status).toBe("SENT");
    });
});

describe("a list that bounces after its email is written", () => {
    const alert = () => enqueueToList(db, "board", "board.notRenewing", { householdName: "Smith", personName: "Sam Smith", year: "2027-2028", actionLink: "https://example.org" });

    it("leaves a pending email stuck and unsent when it is claimed, and the sweep sends nothing", async () => {
        const id = await alert();
        expect(row(id)).toMatchObject({ status: "PENDING", recipient: "board@example.org" });

        boardBouncedAt = new Date();
        await deliverOutbox([id]);
        await sweepEmailOutbox();

        expect(mockDeliver).not.toHaveBeenCalled();
        expect(row(id)).toMatchObject({ status: "FAILED", failureReason: "The Board address bounced (Settings → Email)", autoRetryBy: null });
    });

    it("leaves an email awaiting its automatic retry stuck and unsent", async () => {
        mockDeliver.mockResolvedValueOnce({ outcome: "failed", reason: "Resend is down", transient: true });
        const id = await alert();
        await deliverOutbox([id]);
        expect(row(id).autoRetryBy).toBeInstanceOf(Date);

        boardBouncedAt = new Date();
        const result = await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));

        expect(result.retried).toBe(1);
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(row(id)).toMatchObject({ status: "FAILED", failureReason: "The Board address bounced (Settings → Email)", autoRetryBy: null });
    });

    it("sends a pending email, or its automatic retry, to the list's current address after the address changes", async () => {
        const first = await alert();
        boardAddress = "board-new@example.org";
        mockDeliver.mockResolvedValueOnce({ outcome: "failed", reason: "Resend is down", transient: true });
        await deliverOutbox([first]);
        expect(mockDeliver.mock.calls[0][0]).toBe("board-new@example.org");
        expect(row(first).recipient).toBe("board-new@example.org");

        boardAddress = "board-newer@example.org";
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_5" });
        await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));
        expect(mockDeliver.mock.calls[1][0]).toBe("board-newer@example.org");
        expect(mockDeliver.mock.calls[1][3].idempotencyKey).toBe(providerKey(row(first).idempotencyKey, "board-newer@example.org"));
        expect(row(first)).toMatchObject({ status: "SENT", recipient: "board-newer@example.org" });
    });

    it("sends on Retry to the list's current address once it is changed", async () => {
        const id = await alert();
        boardBouncedAt = new Date();
        await deliverOutbox([id]);

        boardBouncedAt = null;
        boardAddress = "board-new@example.org";
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_4" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });
        expect(mockDeliver).toHaveBeenCalledWith("board-new@example.org", expect.any(String), expect.any(String), expect.anything());
        expect(row(id).status).toBe("SENT");
    });
});

describe("the sweep", () => {
    it("marks a send claimed over 15 minutes ago unconfirmed, timed from then, and sends rows nobody took", async () => {
        const now = new Date();
        const stale = await enqueue();
        const claimedAt = new Date(now.getTime() - 20 * MIN);
        Object.assign(row(stale), { claimedAt });
        const recent = await enqueue();
        Object.assign(row(recent), { claimedAt: new Date(now.getTime() - 5 * MIN) });
        const missed = await enqueue();
        const failed = await enqueue();
        Object.assign(row(failed), { status: "FAILED", firstFailedAt: now });
        const unconfirmed = await enqueue();
        Object.assign(row(unconfirmed), { status: "UNCONFIRMED", firstFailedAt: now });

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_3" });
        const result = await sweepEmailOutbox(now);

        expect(result).toEqual({ unconfirmed: 1, retried: 0, sent: 1, failed: 0 });
        expect(row(stale)).toMatchObject({ status: "UNCONFIRMED", claimedAt: null });
        expect(row(stale).firstFailedAt?.getTime()).toBe(claimedAt.getTime() + 15 * MIN);
        expect(row(recent).status).toBe("PENDING");
        expect(row(missed).status).toBe("SENT");
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(row(failed).status).toBe("FAILED");
        expect(row(unconfirmed).status).toBe("UNCONFIRMED");
    });
});

describe("the automatic retry", () => {
    const HOUR = 60 * MIN;
    const networkDown: Delivery = { outcome: "failed", reason: "Unable to fetch data. The request could not be resolved.", transient: true };
    const later = (ms: number) => new Date(Date.now() + ms);
    const keys = () => mockDeliver.mock.calls.map((c) => c[3].idempotencyKey);
    const sentKey = (id: number) => providerKey(row(id).idempotencyKey, row(id).recipient);

    it("retries a first send that failed for a network reason once, at the nightly sweep, under the same key, and it goes out", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValueOnce(networkDown);
        await deliverOutbox([id]);
        expect(row(id)).toMatchObject({ status: "FAILED", attempts: 1 });
        expect(row(id).autoRetryBy).toBeInstanceOf(Date);
        expect(await outboxStuckItems()).toEqual([]);
        expect((await outboxStatesByKey([row(id).idempotencyKey])).get(row(id).idempotencyKey)).toBe("sending");
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 404 });

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_9" });
        const result = await sweepEmailOutbox(later(HOUR));

        expect(result.retried).toBe(1);
        expect(row(id)).toMatchObject({ status: "SENT", attempts: 2, autoRetryBy: null });
        expect(keys()).toEqual([sentKey(id), sentKey(id)]);
        expect(new Set(mockDeliver.mock.calls.map((c) => c[2])).size).toBe(1);
    });

    it("still retries the rows after one whose retry throws", async () => {
        const [broken, next] = [await enqueue(), await enqueue()];
        mockDeliver.mockResolvedValueOnce(networkDown).mockResolvedValueOnce(networkDown);
        await deliverOutbox([broken, next]);
        outbox.findUniqueOrThrow.mockRejectedValueOnce(new Error("connection lost"));
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_9" });

        const result = await sweepEmailOutbox(later(HOUR));

        expect(result.retried).toBe(1);
        expect(row(broken).status).not.toBe("SENT");
        expect(row(next).status).toBe("SENT");
    });

    it("answers 0 rather than fail the cron run when the retries cannot be read", async () => {
        outbox.findFirst.mockRejectedValueOnce(new Error("database down"));
        await expect(retryDueEmails()).resolves.toBe(0);
        expect(mockLoggerError).toHaveBeenCalledTimes(1);
    });

    it("waits for the pause after the failure", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValueOnce(networkDown);
        await deliverOutbox([id]);
        await sweepEmailOutbox(later(30 * 1000));
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(row(id).status).toBe("FAILED");
    });

    it("puts the email on the Problems list when the retry fails too, and never retries it on its own again", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue(networkDown);
        await deliverOutbox([id]);
        await sweepEmailOutbox(later(HOUR));
        expect(row(id)).toMatchObject({ status: "FAILED", attempts: 2, autoRetryBy: null });
        expect(await outboxStuckItems(later(HOUR))).toEqual([expect.objectContaining({ id: String(id), step: FAILED_STEP })]);

        await sweepEmailOutbox(later(2 * HOUR));
        expect(mockDeliver).toHaveBeenCalledTimes(2);
    });

    it("gives a permanent refusal no retry: the email goes straight to the Problems list", async () => {
        for (const refusal of [
            { outcome: "failed", reason: "Invalid `to` field" },
            { outcome: "undeliverable", reason: "bounced" },
            { outcome: "body_mismatch", reason: "different payload" },
        ] satisfies Delivery[]) {
            mockDeliver.mockReset();
            const id = await enqueue();
            mockDeliver.mockResolvedValueOnce(refusal);
            await deliverOutbox([id]);
            expect(row(id).autoRetryBy).toBeNull();
            expect((await outboxStuckItems()).map((i) => i.id)).toContain(String(id));
            await sweepEmailOutbox(later(HOUR));
            expect(mockDeliver).toHaveBeenCalledTimes(1);
        }
    });

    it("retries a first send with no answer once the sweep marks it unconfirmed, under the same key", async () => {
        const now = new Date();
        const waiting = await enqueue();
        Object.assign(row(waiting), { attempts: 1, claimedAt: new Date(now.getTime() - 15.5 * MIN) });
        const due = await enqueue();
        Object.assign(row(due), { attempts: 1, claimedAt: new Date(now.getTime() - 30 * MIN) });

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_10" });
        const result = await sweepEmailOutbox(now);

        expect(result).toMatchObject({ unconfirmed: 2, retried: 1 });
        expect(row(due).status).toBe("SENT");
        expect(row(waiting).status).toBe("UNCONFIRMED");
        expect(await outboxStuckItems(now)).toEqual([]);
        expect(keys()).toEqual([sentKey(due)]);

        await sweepEmailOutbox(new Date(now.getTime() + HOUR));
        expect(row(waiting).status).toBe("SENT");
        expect(keys()).toEqual([sentKey(due), sentKey(waiting)]);
    });

    it("retries a send Resend still had in flight once", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValueOnce({ outcome: "in_flight" }).mockResolvedValue({ outcome: "sent", messageId: "re_11" });
        await deliverOutbox([id]);
        await sweepEmailOutbox(later(HOUR));
        expect(row(id).status).toBe("SENT");
    });

    it("never retries once the provider's 24-hour key window is near: the email goes to the Problems list", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValueOnce(networkDown);
        await deliverOutbox([id]);
        const pastWindow = later(23 * HOUR + 46 * MIN);
        expect((await outboxStuckItems(pastWindow)).map((i) => i.id)).toEqual([String(id)]);

        await sweepEmailOutbox(pastWindow);
        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(row(id).status).toBe("FAILED");
    });

    describe("when the process stalls between the claim and the request", () => {
        const allButDate = ["hrtime", "nextTick", "performance", "queueMicrotask", "setImmediate", "clearImmediate", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] as const;
        afterEach(() => jest.useRealTimers());

        /** A first send at `start` that failed for a network reason, retried at `claimAt` with the request going at `requestAt`. */
        const stalledRetry = async (start: Date, claimAt: Date, requestAt: Date) => {
            jest.useFakeTimers({ now: start, doNotFake: [...allButDate] });
            const id = await enqueue();
            mockDeliver.mockResolvedValueOnce(networkDown);
            await deliverOutbox([id]);
            jest.setSystemTime(claimAt);
            const read = outbox.findUniqueOrThrow.getMockImplementation()!;
            outbox.findUniqueOrThrow.mockImplementationOnce(async (args) => {
                jest.setSystemTime(requestAt);
                return read(args);
            });
            mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_14" });
            return { id, result: await sweepEmailOutbox(claimAt) };
        };

        it("does not send a retry whose request would go past the key window: it stays stuck to decide, with no retry armed", async () => {
            const start = new Date("2026-12-01T00:00:00Z");
            const { id, result } = await stalledRetry(start, new Date(start.getTime() + 23 * HOUR + 40 * MIN), new Date(start.getTime() + 24 * HOUR + MIN));

            expect(result.retried).toBe(0);
            expect(mockDeliver).toHaveBeenCalledTimes(1);
            expect(row(id)).toMatchObject({ status: "FAILED", attempts: 1, claimedAt: null, autoRetryBy: null });
            const [item] = await outboxStuckItems(new Date());
            expect(item).toMatchObject({ id: String(id), step: FAILED_STEP });
            expect(item.detail).toContain("Over a day old: Retry may deliver a second copy, so decide whether it should still go");

            await sweepEmailOutbox(new Date(start.getTime() + 25 * HOUR));
            expect(mockDeliver).toHaveBeenCalledTimes(1);
        });

        it("still sends a retry whose request goes inside the key window", async () => {
            const start = new Date("2026-12-01T00:00:00Z");
            const { id, result } = await stalledRetry(start, new Date(start.getTime() + 23 * HOUR + 40 * MIN), new Date(start.getTime() + 23 * HOUR + 59 * MIN));

            expect(result.retried).toBe(1);
            expect(mockDeliver).toHaveBeenCalledTimes(2);
            expect(row(id)).toMatchObject({ status: "SENT", attempts: 2 });
        });
    });

    it("at the end of a cron run, waits out the pause of a failure from that run, then retries it once", async () => {
        const earlier = await enqueue();
        mockDeliver.mockResolvedValueOnce(networkDown);
        await deliverOutbox([earlier]);
        row(earlier).firstFailedAt = new Date(Date.now() - HOUR);
        const fresh = await enqueue();
        mockDeliver.mockResolvedValueOnce(networkDown);
        await deliverOutbox([fresh]);

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_13" });
        const waited: number[] = [];
        const wait = async (ms: number) => {
            waited.push(ms);
            row(fresh).firstFailedAt = new Date(Date.now() - MIN);
        };
        expect(await retryDueEmails(wait)).toBe(2);

        expect(waited).toHaveLength(1);
        expect(waited[0]).toBeGreaterThan(0);
        expect(waited[0]).toBeLessThanOrEqual(MIN);
        expect(row(earlier).status).toBe("SENT");
        expect(row(fresh).status).toBe("SENT");
        expect(await retryDueEmails(wait)).toBe(0);
        expect(mockDeliver).toHaveBeenCalledTimes(4);
    });

    it("waits for nothing at the end of a cron run when no failure is in its pause", async () => {
        const wait = jest.fn(async () => undefined);
        expect(await retryDueEmails(wait)).toBe(0);
        expect(wait).not.toHaveBeenCalled();
    });

    it("arms no automatic retry for a person's Retry that fails for a network reason", async () => {
        const id = await enqueue();
        Object.assign(row(id), { status: "FAILED", firstFailedAt: new Date() });
        mockDeliver.mockResolvedValue(networkDown);
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });
        expect(row(id).autoRetryBy).toBeNull();
    });

    it("retries a library's keyed email under the library's key", async () => {
        mockDeliver.mockResolvedValueOnce(networkDown).mockResolvedValue({ outcome: "sent", messageId: "re_12" });
        await postKeyed({
            key: "receipt.rejected",
            to: "pat@example.org",
            ctx: { name: "Pat", receipt: "your receipt", retailer: "Hardware Co", date: "October 27, 2026", actionLink: "https://example.org/receipts/r1" },
            about: "to the uploader of receipt r1",
            idempotencyKey: "receipt-outcome-r1-receipt_rejected-uploader",
        });
        await sweepEmailOutbox(later(HOUR));
        expect(rows[0].status).toBe("SENT");
        const libraryKey = providerKey("receipt-outcome-r1-receipt_rejected-uploader", "pat@example.org");
        expect(keys()).toEqual([libraryKey, libraryKey]);
    });
});

describe("the Problems list", () => {
    it("lists failed, unconfirmed and unanswered sends with what they are and why, and nothing else", async () => {
        const now = new Date();
        const failed = await enqueue();
        Object.assign(row(failed), { status: "FAILED", firstFailedAt: now, failureReason: "Invalid `to` field" });
        const hanging = await enqueue();
        const claimedAt = new Date(now.getTime() - 16 * MIN);
        Object.assign(row(hanging), { claimedAt });
        Object.assign(row(await enqueue()), { status: "SENT" });
        Object.assign(row(await enqueue()), { status: "DISMISSED", firstFailedAt: now });
        await enqueue();

        const items = await outboxStuckItems(now);
        expect(items).toEqual([
            { id: String(failed), step: FAILED_STEP, href: null, failedAt: now, detail: "Payment-open email to the Smith household leads. Invalid `to` field" },
            {
                id: String(hanging), step: UNCONFIRMED_STEP, href: null, failedAt: new Date(claimedAt.getTime() + 15 * MIN),
                detail: expect.stringContaining("No answer from the mail provider within 15 minutes"),
            },
        ]);
    });

    it("says a person must decide once the email is over a day old", async () => {
        const now = new Date();
        const id = await enqueue();
        Object.assign(row(id), { status: "UNCONFIRMED", firstFailedAt: now, failureReason: "x", createdAt: new Date(now.getTime() - 25 * 60 * MIN) });
        const [item] = await outboxStuckItems(now);
        expect(item.detail).toMatch(/Over a day old: Retry may deliver a second copy/);
    });
});

describe("Retry", () => {
    it("resends the stored copy under the same key, and answers 409 while it keeps failing", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "boom" });
        await deliverOutbox([id]);
        const firstFailedAt = row(id).firstFailedAt;

        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });
        expect(row(id)).toMatchObject({ status: "FAILED", attempts: 2, firstFailedAt });

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_4" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });
        expect(row(id).status).toBe("SENT");
        const keys = mockDeliver.mock.calls.map((c) => c[3].idempotencyKey);
        expect(new Set(keys).size).toBe(1);
        expect(new Set(mockDeliver.mock.calls.map((c) => c[2])).size).toBe(1);
    });

    it("keeps an email unconfirmed while Resend says the earlier try is still in flight", async () => {
        const id = await enqueue();
        Object.assign(row(id), { status: "UNCONFIRMED", firstFailedAt: new Date() });
        mockDeliver.mockResolvedValue({ outcome: "in_flight" });
        await expect(retryOutboxEmail({ id: String(id), step: UNCONFIRMED_STEP })).rejects.toMatchObject({ status: 409 });
        expect(row(id).status).toBe("UNCONFIRMED");
    });

    it("still sends an email over a day old", async () => {
        const now = new Date();
        const id = await enqueue();
        Object.assign(row(id), { status: "UNCONFIRMED", firstFailedAt: now, createdAt: new Date(now.getTime() - 48 * 60 * MIN) });
        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_5" });
        await retryOutboxEmail({ id: String(id), step: UNCONFIRMED_STEP }, now);
        expect(row(id).status).toBe("SENT");
    });

    it("answers 404 for an email that is not stuck, or an unknown step or id", async () => {
        const id = await enqueue();
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 404 });
        Object.assign(row(id), { status: "FAILED", firstFailedAt: new Date() });
        await expect(retryOutboxEmail({ id: String(id), step: "other" })).rejects.toMatchObject({ status: 404 });
        await expect(retryOutboxEmail({ id: "abc", step: FAILED_STEP })).rejects.toMatchObject({ status: 404 });
        expect(mockDeliver).not.toHaveBeenCalled();
    });
});

describe("Retry after the address is corrected", () => {
    it("readdresses an email awaiting its automatic retry, so the retry goes to the corrected address", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "network down", transient: true });
        await deliverOutbox([id]);
        expect(row(id).autoRetryBy).not.toBeNull();
        await readdressUnsentEmails(db, "lead@example.org", "new@example.org");
        mockDeliver.mockReset().mockResolvedValue({ outcome: "sent", messageId: "re_7" });
        await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));
        expect(mockDeliver.mock.calls.map((c) => c[0])).toEqual(["new@example.org"]);
        expect(row(id).status).toBe("SENT");
    });

    const heldThenCorrected = async (next: string) => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "undeliverable", reason: "flagged" });
        await deliverOutbox([id]);
        expect(row(id).status).toBe("FAILED");
        await readdressUnsentEmails(db, "lead@example.org", next);
        mockDeliver.mockReset().mockResolvedValue({ outcome: "sent", messageId: "re_6" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });
        return id;
    };

    it("sends to the corrected address", async () => {
        const id = await heldThenCorrected(" New@Example.org ");
        expect(mockDeliver.mock.calls.map((c) => c[0])).toEqual(["new@example.org"]);
        expect(row(id).status).toBe("SENT");
    });

    it("sends to the same address when the correction leaves it unchanged", async () => {
        await heldThenCorrected("LEAD@example.org");
        expect(mockDeliver.mock.calls.map((c) => c[0])).toEqual(["lead@example.org"]);
    });

    it("sends under a new Resend key for the new address, the same on a repeat Retry", async () => {
        const id = await enqueue();
        mockDeliver.mockResolvedValue({ outcome: "failed", reason: "boom" });
        await deliverOutbox([id]);
        await readdressUnsentEmails(db, "lead@example.org", "new@example.org");
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });

        const [oldKey, newKey, repeatKey] = mockDeliver.mock.calls.map((c) => c[3].idempotencyKey);
        expect(oldKey).toBe(providerKey(row(id).idempotencyKey, "lead@example.org"));
        expect(newKey).toBe(providerKey(row(id).idempotencyKey, "new@example.org"));
        expect(newKey).not.toBe(oldKey);
        expect(repeatKey).toBe(newKey);
        expect(row(id).idempotencyKey).toMatch(/^outbox-/);
    });

    it("readdresses an unsent and an in-flight email, and leaves a sent one and a list's alone", async () => {
        const unsent = await enqueue();
        const sent = await enqueue();
        const inFlight = await enqueue();
        Object.assign(row(sent), { status: "SENT" });
        Object.assign(row(inFlight), { claimedAt: new Date() });
        const listed = await enqueueToList(db, "board", "board.notRenewing", { householdName: "Smith", personName: "Sam Smith", year: "2027-2028", actionLink: "https://example.org" });
        Object.assign(row(listed), { recipient: "lead@example.org", status: "FAILED", firstFailedAt: new Date() });

        await readdressUnsentEmails(db, "lead@example.org", "new@example.org");

        expect([unsent, sent, inFlight, listed].map((id) => row(id).recipient))
            .toEqual(["new@example.org", "lead@example.org", "new@example.org", "lead@example.org"]);
    });
});

describe("an address that changes while a send is out", () => {
    const networkDown: Delivery = { outcome: "failed", reason: "network down", transient: true };

    /** Starts the first send of a new email, changes the address to `next` while it is out, then answers it with `answer`. */
    const changedDuringSend = async (next: string | null, answer: Delivery) => {
        const id = await enqueue();
        let answerSend!: (d: Delivery) => void;
        let sendStarted!: () => void;
        const started = new Promise<void>((resolve) => { sendStarted = resolve; });
        mockDeliver.mockImplementationOnce(() => {
            sendStarted();
            return new Promise<Delivery>((resolve) => { answerSend = resolve; });
        });
        const sending = deliverOutbox([id]);
        await started;
        await readdressUnsentEmails(db, "lead@example.org", next);
        answerSend(answer);
        await sending;
        return id;
    };

    it("sends the send in flight to the address it read, and records that address when it goes", async () => {
        const id = await changedDuringSend("new@example.org", { outcome: "sent", messageId: "re_1" });
        expect(mockDeliver.mock.calls.map((c) => c[0])).toEqual(["lead@example.org"]);
        expect(row(id)).toMatchObject({ status: "SENT", recipient: "lead@example.org" });
        await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));
        expect(mockDeliver).toHaveBeenCalledTimes(1);
    });

    it("sends the automatic retry of a failed send to the corrected address, under that address's key", async () => {
        const id = await changedDuringSend("new@example.org", networkDown);
        expect(row(id)).toMatchObject({ status: "FAILED", recipient: "new@example.org" });
        expect(row(id).autoRetryBy).toBeInstanceOf(Date);

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_2" });
        await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));

        expect(mockDeliver.mock.calls.map((c) => [c[0], c[3].idempotencyKey])).toEqual([
            ["lead@example.org", providerKey(row(id).idempotencyKey, "lead@example.org")],
            ["new@example.org", providerKey(row(id).idempotencyKey, "new@example.org")],
        ]);
        expect(row(id)).toMatchObject({ status: "SENT", recipient: "new@example.org" });
    });

    it("sends a person's Retry of a failed send to the corrected address, under that address's key", async () => {
        const id = await changedDuringSend("new@example.org", { outcome: "failed", reason: "boom" });
        expect(row(id)).toMatchObject({ status: "FAILED", recipient: "new@example.org", autoRetryBy: null });

        mockDeliver.mockResolvedValue({ outcome: "sent", messageId: "re_3" });
        await retryOutboxEmail({ id: String(id), step: FAILED_STEP });

        expect(mockDeliver.mock.calls.map((c) => [c[0], c[3].idempotencyKey])).toEqual([
            ["lead@example.org", providerKey(row(id).idempotencyKey, "lead@example.org")],
            ["new@example.org", providerKey(row(id).idempotencyKey, "new@example.org")],
        ]);
        expect(row(id).status).toBe("SENT");
    });

    it("sends nothing more once the address is cleared: the email is stuck, saying the person has no address", async () => {
        const id = await changedDuringSend(null, networkDown);
        expect(row(id)).toMatchObject({ status: "FAILED", recipient: "", autoRetryBy: null });

        await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 409 });

        expect(mockDeliver).toHaveBeenCalledTimes(1);
        expect(await outboxStuckItems()).toEqual([expect.objectContaining({
            id: String(id), step: FAILED_STEP, detail: expect.stringContaining("has no email address on file"),
        })]);
    });

    it("records a send in flight that goes after the address is cleared as sent to the address it used", async () => {
        const id = await changedDuringSend(null, { outcome: "sent", messageId: "re_4" });
        expect(row(id)).toMatchObject({ status: "SENT", recipient: "lead@example.org" });
        expect(await outboxStuckItems()).toEqual([]);
        await sweepEmailOutbox(new Date(Date.now() + 60 * MIN));
        expect(mockDeliver).toHaveBeenCalledTimes(1);
    });

    it("holds an unsent email when the address is cleared before it goes", async () => {
        const id = await enqueue();
        await readdressUnsentEmails(db, "lead@example.org", "");
        await sweepEmailOutbox();
        expect(mockDeliver).not.toHaveBeenCalled();
        expect(row(id)).toMatchObject({ status: "FAILED", recipient: "" });
        expect(row(id).firstFailedAt).toBeInstanceOf(Date);
    });
});

describe("Dismiss", () => {
    it("marks a stuck email dismissed, which leaves the list and can no longer be retried", async () => {
        const id = await enqueue();
        Object.assign(row(id), { status: "FAILED", firstFailedAt: new Date() });
        await dismissOutboxEmail(mockPrisma as unknown as TxClient, { id: String(id), step: FAILED_STEP });
        expect(row(id).status).toBe("DISMISSED");
        expect(await outboxStuckItems()).toEqual([]);
        await expect(retryOutboxEmail({ id: String(id), step: FAILED_STEP })).rejects.toMatchObject({ status: 404 });
    });

    it("leaves a sent email alone", async () => {
        const id = await enqueue();
        Object.assign(row(id), { status: "SENT" });
        await dismissOutboxEmail(mockPrisma as unknown as TxClient, { id: String(id), step: FAILED_STEP });
        expect(row(id).status).toBe("SENT");
    });
});
