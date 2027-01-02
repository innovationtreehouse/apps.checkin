/**
 * @jest-environment node
 */
import { ServiceError, type StuckItem } from "@checkin/component-kit";
import { cronScheduleProblems, getCronJobStatuses, unscheduledCronRoutes } from "@/lib/cronRuns";
import { logBackendError } from "@/lib/logger";
import type { TemplateCtx } from "@/lib/email-templates/registry";
import { sendTemplated } from "@/lib/email-templates/send";
import prisma from "@/lib/prisma";
import { upcomingCheckLapses } from "@/lib/membership/upcomingCheckLapses";
import { countProblems, dismissProblem, getProblems, LIBRARY_DB_VARS, PROBLEMS_COUNT_TTL_MS, retryProblem, sendProblemsDigest, SHOPIFY_READ_STALE_AFTER_MS, SHOPIFY_READER_DIAGNOSTICS_HREF, UNPAID_PAYOUT_LINES_MAX, UPCOMING_LAPSES_HREF } from "../problems";
import { SETTLE_ON_PAGE, SHOPIFY_READ_ERROR_MAX_CHARS } from "../problemsLines";

// Model objects made on first use and open to assignment, $transaction included, which the shared mock does not take.
jest.mock("@/lib/prisma", () => ({
    __esModule: true,
    default: new Proxy<Record<string | symbol, unknown>>({}, {
        get: (models, key) => (models[key] ??= {}),
        set: (models, key, value) => {
            models[key] = value;
            return true;
        },
    }),
}));
jest.mock("@/lib/cronRuns", () => ({ getCronJobStatuses: jest.fn(), cronScheduleProblems: jest.fn(() => []), unscheduledCronRoutes: jest.fn(() => []) }));
jest.mock("@/lib/email-templates/send", () => ({ sendTemplated: jest.fn() }));
jest.mock("@/lib/logger", () => ({ ...jest.requireActual("@/lib/logger"), logBackendError: jest.fn() }));
jest.mock("@checkin/receipt", () => ({ stuckItems: jest.fn(), problemNotices: jest.fn(), retryStuckItem: jest.fn(), dismissStuckItem: jest.fn() }));
jest.mock("@checkin/expense", () => ({ stuckItems: jest.fn(), retryStuckItem: jest.fn() }));
jest.mock("@checkin/bulk-donation", () => ({ stuckItems: jest.fn(), retryStuckItem: jest.fn(), getOrgId: jest.fn(), manualInKindService: { loadInventory: jest.fn() } }));
jest.mock("@checkin/income", () => ({ stuckItems: jest.fn(), retryStuckItem: jest.fn() }));
jest.mock("@checkin/workflow-mapping", () => ({ stuckItems: jest.fn(), problemNotices: jest.fn(), retryStuckItem: jest.fn() }));
jest.mock("@checkin/local-inventory", () => ({ stuckItems: jest.fn(), retryStuckItem: jest.fn() }));
jest.mock("@/lib/finance/postingRuns", () => ({ currentPostingWarnings: jest.fn() }));
jest.mock("@/lib/membership/positionCheck", () => ({ checkEmailStuckItems: jest.fn(), retryCheckEmail: jest.fn() }));
jest.mock("@/lib/emailOutbox", () => ({ OUTBOX_LIBRARY: "email outbox", outboxStuckItems: jest.fn(), retryOutboxEmail: jest.fn(), dismissOutboxEmail: jest.fn() }));
jest.mock("@/lib/outreach/outbox", () => ({ outreachNotOwed: jest.fn() }));
jest.mock("@/lib/shopifyRead/client", () => ({ scheduledReadState: jest.fn(), unpaidPayoutsPastRereadWindow: jest.fn(), PAYOUT_REREAD_WINDOW_DAYS: 30 }));
jest.mock("@/lib/appSettings", () => ({ resolveDisplayTimezone: jest.fn(), orgToday: jest.fn() }));
jest.mock("@/lib/quickbooks/health", () => ({ checkQuickBooksSignIn: jest.fn() }));
jest.mock("@/lib/receipt/mailboxHealth", () => ({ getReceiptMailboxHealth: jest.fn() }));

const receipt = jest.requireMock<{ stuckItems: jest.Mock; problemNotices: jest.Mock; retryStuckItem: jest.Mock; dismissStuckItem: jest.Mock }>("@checkin/receipt");
const expense = jest.requireMock<{ stuckItems: jest.Mock; retryStuckItem: jest.Mock }>("@checkin/expense");
const gifts = jest.requireMock<{ stuckItems: jest.Mock; retryStuckItem: jest.Mock; getOrgId: jest.Mock; manualInKindService: { loadInventory: jest.Mock } }>("@checkin/bulk-donation");
const income = jest.requireMock<{ stuckItems: jest.Mock; retryStuckItem: jest.Mock }>("@checkin/income");
const mapping = jest.requireMock<{ stuckItems: jest.Mock; problemNotices: jest.Mock; retryStuckItem: jest.Mock }>("@checkin/workflow-mapping");
const inventory = jest.requireMock<{ stuckItems: jest.Mock; retryStuckItem: jest.Mock }>("@checkin/local-inventory");
const { currentPostingWarnings } = jest.requireMock<{ currentPostingWarnings: jest.Mock }>("@/lib/finance/postingRuns");
const positionCheck = jest.requireMock<{ checkEmailStuckItems: jest.Mock; retryCheckEmail: jest.Mock }>("@/lib/membership/positionCheck");
const outbox = jest.requireMock<{ outboxStuckItems: jest.Mock; retryOutboxEmail: jest.Mock; dismissOutboxEmail: jest.Mock }>("@/lib/emailOutbox");
const { outreachNotOwed } = jest.requireMock<{ outreachNotOwed: jest.Mock }>("@/lib/outreach/outbox");
const { scheduledReadState, unpaidPayoutsPastRereadWindow } = jest.requireMock<{ scheduledReadState: jest.Mock; unpaidPayoutsPastRereadWindow: jest.Mock }>("@/lib/shopifyRead/client");
const { resolveDisplayTimezone, orgToday } = jest.requireMock<{ resolveDisplayTimezone: jest.Mock; orgToday: jest.Mock }>("@/lib/appSettings");
const { checkQuickBooksSignIn } = jest.requireMock<{ checkQuickBooksSignIn: jest.Mock }>("@/lib/quickbooks/health");
const { getReceiptMailboxHealth } = jest.requireMock<{ getReceiptMailboxHealth: jest.Mock }>("@/lib/receipt/mailboxHealth");
const findSignInFailures = jest.fn();

const NOW = new Date("2026-11-08T08:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);
const findSettings = jest.fn();
const countEmailFailures = jest.fn();
const TIMESTAMP_FIELD = { modelName: "IntegrationErrorLog", name: "timestamp" };
const NOT_WRITTEN_RESOLVED = [{ resolvedAt: null }, { resolvedAt: { gt: TIMESTAMP_FIELD } }];
const EMAIL_SOURCES = { in: ["email", "post-event-email"] };
/** Answers the window count with `n` and the older-unresolved count with `older`. */
const windowFailures = (n: number, older = 0) =>
    countEmailFailures.mockImplementation(async ({ where }: { where: { OR?: unknown } }) => (where.OR ? n : older));
const findAgreementFileFailures = jest.fn();
const findPreviousRun = jest.fn();
const firstRuns = jest.fn();
// A dismissal with no `dismissedAt` reads as made at the moment it is read.
type Dismissal = { library: string; step: string; itemId: string; failedAt: Date; dismissedById: number; note?: string | null; dismissedAt?: Date };
let dismissals: Dismissal[] = [];
type Wanted = { library: string; step: string; itemId: string; failedAt: Date };
const sameKey = (w: Wanted, d: Dismissal) => w.library === d.library && w.step === d.step && w.itemId === d.itemId && w.failedAt.getTime() === d.failedAt.getTime();
const findDismissals = jest.fn().mockImplementation(async ({ where }: { where: { OR: Wanted[] } }) =>
    dismissals.filter((d) => where.OR.some((w) => sameKey(w, d))).map((d) => ({ ...d, dismissedAt: d.dismissedAt ?? new Date() })));
const renewDismissals = jest.fn().mockImplementation(async ({ where, data }: { where: Wanted & { dismissedAt: { lte: Date } }; data: Partial<Dismissal> }) => {
    const stale = dismissals.filter((d) => sameKey(where, d) && d.dismissedAt !== undefined && d.dismissedAt <= where.dismissedAt.lte);
    stale.forEach((d) => Object.assign(d, data));
    return { count: stale.length };
});
const createDismissals = jest.fn().mockImplementation(async ({ data }: { data: Dismissal[] }) => {
    const fresh = data.filter((d) => !dismissals.some((e) => e.library === d.library && e.step === d.step && e.itemId === d.itemId && e.failedAt.getTime() === d.failedAt.getTime()));
    dismissals.push(...fresh);
    return { count: fresh.length };
});
const auditCreate = jest.fn();
const findFlaggedPeople = jest.fn();
const clearFlag = jest.fn();
const tx = { problemDismissal: { createMany: createDismissals, updateMany: renewDismissals }, auditLog: { create: auditCreate }, person: { updateMany: clearFlag } };
const digestCtx = () => jest.mocked(sendTemplated).mock.calls[0][2] as TemplateCtx<"ops.problemsDigest">;

beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    for (const name of LIBRARY_DB_VARS) process.env[name] = "postgres://test";
    for (const lib of [receipt, expense, gifts, income, mapping, inventory]) lib.stuckItems.mockResolvedValue([]);
    receipt.problemNotices.mockResolvedValue([]);
    mapping.problemNotices.mockResolvedValue([]);
    prisma.boardSettings.findUnique = findSettings;
    prisma.integrationErrorLog.count = countEmailFailures;
    Object.assign(prisma.integrationErrorLog, { fields: { timestamp: TIMESTAMP_FIELD } });
    prisma.integrationErrorLog.findMany = findAgreementFileFailures;
    findAgreementFileFailures.mockResolvedValue([]);
    prisma.cronRunLog.findFirst = findPreviousRun;
    prisma.cronRunLog.groupBy = firstRuns;
    findPreviousRun.mockResolvedValue(null);
    firstRuns.mockResolvedValue([]);
    dismissals = [];
    prisma.problemDismissal.findMany = findDismissals;
    auditCreate.mockResolvedValue({});
    prisma.$transaction = jest.fn().mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
    prisma.orgMembershipProcess.findMany = jest.fn().mockResolvedValue([]);
    prisma.clearanceStepFailure.findMany = jest.fn().mockResolvedValue([]);
    prisma.lifecycleDriftReport.findMany = jest.fn().mockResolvedValue([]);
    prisma.signInFailure.findMany = findSignInFailures;
    findSignInFailures.mockResolvedValue([]);
    checkQuickBooksSignIn.mockResolvedValue(undefined);
    getReceiptMailboxHealth.mockResolvedValue([]);
    countEmailFailures.mockResolvedValue(0);
    prisma.person.findMany = findFlaggedPeople;
    findFlaggedPeople.mockResolvedValue([]);
    clearFlag.mockResolvedValue({ count: 1 });
    findSettings.mockResolvedValue({ financeAlertEmailAddress: "finance@example.org", sysadminEmailAddress: "sysadmins@example.org", boardEmailAddress: "board@example.org" });
    jest.mocked(getCronJobStatuses).mockResolvedValue([{ job: "nightly", lastSuccessAt: hoursAgo(1), stale: false }]);
    jest.mocked(sendTemplated).mockResolvedValue(true);
    currentPostingWarnings.mockResolvedValue([]);
    positionCheck.checkEmailStuckItems.mockResolvedValue([]);
    outbox.outboxStuckItems.mockResolvedValue([]);
    scheduledReadState.mockResolvedValue(null);
    unpaidPayoutsPastRereadWindow.mockResolvedValue([]);
    resolveDisplayTimezone.mockResolvedValue("America/Chicago");
});

afterAll(() => {
    for (const name of LIBRARY_DB_VARS) delete process.env[name];
});

describe("retryProblem", () => {
    const BY = { userId: 5, username: "Pat" };

    it("retries a background-check email with no library database configured", async () => {
        for (const name of LIBRARY_DB_VARS) delete process.env[name];
        await retryProblem({ library: "background check", step: "check email", id: "7" }, BY);

        expect(positionCheck.retryCheckEmail).toHaveBeenCalledWith({ id: "7", step: "check email" }, BY);
    });

    it("resends a stuck email through the outbox, with no library database configured", async () => {
        for (const name of LIBRARY_DB_VARS) delete process.env[name];
        await retryProblem({ library: "email outbox", step: "failed email", id: "12" }, BY);

        expect(outbox.retryOutboxEmail).toHaveBeenCalledWith({ id: "12", step: "failed email" });
    });

    it("dismisses, in the presser's name, an outreach message whose recipient now fails the send-time checks, and sends nothing", async () => {
        outreachNotOwed.mockResolvedValue("The household was denied");
        outbox.outboxStuckItems.mockResolvedValue([{ id: "12", step: "failed email", href: null, failedAt: hoursAgo(3), detail: "Renewal-opening outreach email to Lee" }]);

        await expect(retryProblem({ library: "email outbox", step: "failed email", id: "12" }, BY)).rejects.toMatchObject({ status: 409, reason: "The household was denied" });

        expect(outreachNotOwed).toHaveBeenCalledWith("12");
        expect(outbox.retryOutboxEmail).not.toHaveBeenCalled();
        expect(outbox.dismissOutboxEmail).toHaveBeenCalledWith(tx, { step: "failed email", id: "12", failedAt: hoursAgo(3) });
        expect(dismissals).toEqual([{ library: "email outbox", step: "failed email", itemId: "12", failedAt: hoursAgo(3), dismissedById: 5, note: "The household was denied" }]);
    });

    it("hands the expense library the person who pressed Retry", async () => {
        await retryProblem({ library: "expense", step: "QuickBooks posting", id: "e1" }, BY);

        expect(expense.retryStuckItem).toHaveBeenCalledWith({ id: "e1", step: "QuickBooks posting" }, BY);
    });

    it("hands the income library the person who pressed Retry", async () => {
        await retryProblem({ library: "income", step: "QuickBooks posting over cap", id: "7" }, BY);

        expect(income.retryStuckItem).toHaveBeenCalledWith({ id: "7", step: "QuickBooks posting over cap" }, BY);
    });

    it("runs the step through the library the item is listed under", async () => {
        await retryProblem({ library: "gifts", step: "QuickBooks posting", id: "receipt 4" }, BY);

        expect(gifts.retryStuckItem).toHaveBeenCalledWith({ id: "receipt 4", step: "QuickBooks posting" });
        expect(expense.retryStuckItem).not.toHaveBeenCalled();
    });

    describe("a manual gift's inventory load", () => {
        const DELTA = { library: "local inventory", step: "inventory delta", id: "donation:12" };

        beforeEach(() => {
            gifts.getOrgId.mockResolvedValue("org-1");
            inventory.retryStuckItem.mockResolvedValue(undefined);
            gifts.manualInKindService.loadInventory.mockResolvedValue(undefined);
        });

        it("retries the load through the gift, which marks it loaded", async () => {
            await retryProblem(DELTA, BY);

            expect(gifts.manualInKindService.loadInventory).toHaveBeenCalledWith("org-1", 12);
            expect(inventory.retryStuckItem).not.toHaveBeenCalled();
        });

        it("tells the person a refused gift's goods do not go into stock, and loads nothing", async () => {
            gifts.manualInKindService.loadInventory.mockRejectedValue(new ServiceError(409, "This gift was refused; its goods do not go into stock"));

            await expect(retryProblem(DELTA, BY)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/refused/) });
            expect(inventory.retryStuckItem).not.toHaveBeenCalled();
        });

        it("retries the stored delta when the gifts library is not wired", async () => {
            delete process.env.BULK_DONATION_DATABASE_URL;

            await retryProblem(DELTA, BY);

            expect(inventory.retryStuckItem).toHaveBeenCalledWith({ id: "donation:12", step: "inventory delta" });
            expect(gifts.manualInKindService.loadInventory).not.toHaveBeenCalled();
        });

        it.each([
            ["a receipt's delta", { ...DELTA, id: "rcpt-1" }],
            ["a catalog event", { ...DELTA, step: "catalog event", id: "8" }],
            ["a provisional item", { ...DELTA, step: "provisional item", id: "2000000000015" }],
        ])("does not touch gifts for %s", async (_what, item) => {
            await retryProblem(item, BY);

            expect(inventory.retryStuckItem).toHaveBeenCalledWith({ id: item.id, step: item.step });
            expect(gifts.manualInKindService.loadInventory).not.toHaveBeenCalled();
        });
    });

    it("sends a stuck clearance step to its own retry, and a stuck settle to the settle's", async () => {
        const failedAt = hoursAgo(3);
        prisma.clearanceStepFailure.findUnique = jest.fn().mockResolvedValue({ id: 1, failedAt, process: { shopifyOrderId: "77", orgMembership: { householdId: 4 } } });
        const cleared = jest.fn().mockResolvedValue({ count: 1 });
        prisma.clearanceStepFailure.deleteMany = cleared;

        await retryProblem({ library: "membership", step: "person agreement trigger", id: "12" }, BY);
        expect(cleared).toHaveBeenCalledWith({ where: { id: 1 } });

        prisma.orgMembershipProcess.findFirst = jest.fn().mockResolvedValue(null);
        await expect(retryProblem({ library: "membership", step: "background-check settle", id: "12" }, BY)).rejects.toMatchObject({ status: 404 });
        expect(cleared).toHaveBeenCalledTimes(1);
    });

    it("hands the receipt library who pressed Retry", async () => {
        await retryProblem({ library: "receipt", step: "mail message", id: "7" }, BY);

        expect(receipt.retryStuckItem).toHaveBeenCalledWith({ id: "7", step: "mail message" }, BY);
    });

    it("passes the library's refusal through", async () => {
        receipt.retryStuckItem.mockRejectedValue(new ServiceError(409, "failed again"));

        await expect(retryProblem({ library: "receipt", step: "flow", id: "r1" }, BY)).rejects.toMatchObject({ status: 409 });
    });

    it.each([
        ["a library not on the list", "inventory"],
        ["a library with no database", "expense"],
    ])("answers 404 for %s", async (_what, library) => {
        delete process.env.EXPENSE_DATABASE_URL;

        await expect(retryProblem({ library, step: "intake", id: "e1" }, BY)).rejects.toMatchObject({ status: 404 });
        expect(expense.retryStuckItem).not.toHaveBeenCalled();
    });
});

describe("dismissProblem", () => {
    const BY = { userId: 5 };
    const stuck = (failedAt: Date) => [{ id: "e1", step: "intake", href: null, failedAt }];

    it("takes a listed item off the list, recording its failure time and who dismissed it, audited in the same transaction", async () => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        await dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Handled");
        expect(dismissals).toEqual([{ library: "expense", step: "intake", itemId: "e1", failedAt: hoursAgo(30), dismissedById: 5, note: "Handled" }]);
        expect(auditCreate).toHaveBeenCalledTimes(1);
        expect(auditCreate.mock.calls[0][0].data).toEqual({
            actorId: 5,
            actorSystem: null,
            action: "CREATE",
            tableName: "PROBLEM_DISMISS",
            affectedEntityId: 0,
            newData: { library: "expense", step: "intake", id: "e1", note: "Handled" },
        });
        expect((await getProblems()).items).toEqual([]);
    });

    it("keeps the note with the dismissal and its audit row", async () => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        await dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Paid by hand");
        expect(dismissals).toEqual([{ library: "expense", step: "intake", itemId: "e1", failedAt: hoursAgo(30), dismissedById: 5, note: "Paid by hand" }]);
        expect(auditCreate.mock.calls[0][0].data.newData).toEqual({ library: "expense", step: "intake", id: "e1", note: "Paid by hand" });
    });

    describe("an off-diagram lifecycle row", () => {
        const reportedAt = hoursAgo(400);

        beforeEach(() => {
            prisma.lifecycleDriftReport.findMany = jest.fn().mockResolvedValue([{ model: "OrgMembershipProcess", key: "process 12", invariant: "intake-is-unpaid", firstReportedAt: reportedAt }]);
        });

        it("is listed as an alert from when it was first reported, linking to the Lifecycle tab", async () => {
            const { items } = await getProblems(NOW);

            expect(items).toEqual([expect.objectContaining({ library: "lifecycle", step: "intake-is-unpaid", id: "process 12", failedAt: reportedAt, alert: true, href: "/system-status/lifecycle" })]);
            expect(items[0].detail).toContain("OrgMembershipProcess process 12 breaks invariant intake-is-unpaid");
        });

        it("is in the daily email's lines, and sends the Board copy after two weeks", async () => {
            await sendProblemsDigest(NOW);

            expect(digestCtx().items).toContain("Lifecycle drift: OrgMembershipProcess process 12");
            expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
        });

        it("has nothing to retry", async () => {
            await expect(retryProblem({ library: "lifecycle", step: "intake-is-unpaid", id: "process 12" }, { userId: 5, username: null })).rejects.toMatchObject({ status: 409 });
        });
    });

    describe("a sign-in that can't be refreshed", () => {
        const QB = { signIn: "quickbooks", reason: null, failingSince: hoursAgo(15 * 24) };
        const MAILBOX = { signIn: "receipt-mailbox", reason: "Gmail token refresher gmail-fn failed", failingSince: hoursAgo(2) };

        it("lists nothing while both sign-ins refresh", async () => {
            const { items, unread } = await getProblems(NOW);
            expect(items).toEqual([]);
            expect(unread).toEqual([]);
        });

        it("lists QuickBooks and the receipts mailbox as alerts linking to System Status, without calling a refresher", async () => {
            findSignInFailures.mockResolvedValue([QB, MAILBOX]);
            const { items } = await getProblems(NOW);

            expect(items).toEqual([
                expect.objectContaining({ library: "sign-in", step: "sign-in refresh", id: "quickbooks", failedAt: QB.failingSince, alert: true, href: "/system-status/health" }),
                expect.objectContaining({ library: "sign-in", step: "sign-in refresh", id: "receipt-mailbox", failedAt: MAILBOX.failingSince, alert: true, href: "/system-status/health" }),
            ]);
            expect(items[0].detail).toMatch(/nothing is posted to QuickBooks.*reconnects it/);
            expect(items[1].detail).toMatch(/mailed receipts are not read.*reconnects it/);
            expect(checkQuickBooksSignIn).not.toHaveBeenCalled();
            expect(getReceiptMailboxHealth).not.toHaveBeenCalled();
        });

        it("checks both sign-ins before the daily email reads the list, and emails the line", async () => {
            const checkedFirst: boolean[] = [];
            findSignInFailures.mockImplementation(async () => {
                checkedFirst.push(checkQuickBooksSignIn.mock.calls.length > 0 && getReceiptMailboxHealth.mock.calls.length > 0);
                return [MAILBOX];
            });
            await sendProblemsDigest(NOW);

            expect(checkedFirst).toEqual([true]);
            expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
            expect(digestCtx().items).toMatch(/^Receipts mailbox sign-in can't be refreshed, so mailed receipts are not read/);
        });

        it("copies the Board once a sign-in has failed two weeks", async () => {
            findSignInFailures.mockResolvedValue([QB]);
            await sendProblemsDigest(NOW);
            expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
        });

        it("still sends when the sign-ins can't be checked", async () => {
            jest.spyOn(console, "error").mockImplementation(() => {});
            checkQuickBooksSignIn.mockRejectedValue(new Error("boom"));
            findSignInFailures.mockResolvedValue([QB]);
            await sendProblemsDigest(NOW);
            expect(digestCtx().items).toMatch(/^QuickBooks sign-in can't be refreshed/);
        });

        it("has nothing to retry", async () => {
            findSignInFailures.mockResolvedValue([QB]);
            await expect(retryProblem({ library: "sign-in", step: "sign-in refresh", id: "quickbooks" }, { userId: 5, username: null })).rejects.toMatchObject({ status: 409 });
        });
    });

    it("marks a dismissed outbox email dismissed in the dismissal's transaction, and lists its detail line", async () => {
        const item = { id: "12", step: "failed email", href: null, failedAt: hoursAgo(30), detail: "Welcome email to the Smith household leads. Invalid `to` field" };
        outbox.outboxStuckItems.mockResolvedValue([item]);
        expect((await getProblems()).items).toEqual([{ ...item, library: "email outbox" }]);

        await dismissProblem({ library: "email outbox", step: "failed email", id: "12" }, BY, "Handled");
        expect(outbox.dismissOutboxEmail).toHaveBeenCalledWith(tx, { step: "failed email", id: "12", failedAt: hoursAgo(30) });
        expect(dismissals).toEqual([{ library: "email outbox", step: "failed email", itemId: "12", failedAt: hoursAgo(30), dismissedById: 5, note: "Handled" }]);
    });

    describe("an address the mail provider flagged", () => {
        const flaggedAt = hoursAgo(50);

        beforeEach(() => {
            findFlaggedPeople.mockResolvedValue([{ id: 31, name: "Jane Doe", email: "jane@example.org", emailUndeliverableAt: flaggedAt }]);
        });

        it("is listed as an alert naming the person and the masked address", async () => {
            const { items } = await getProblems(NOW);

            expect(items).toEqual([expect.objectContaining({ library: "email addresses", step: "undeliverable address", id: "31", failedAt: flaggedAt, alert: true })]);
            expect(items[0].detail).toContain("Jane Doe (j***@example.org)");
            expect(items[0].detail).not.toContain("jane@example.org");
        });

        it("clears the flag it was listed with when dismissed, in the dismissal's transaction", async () => {
            await dismissProblem({ library: "email addresses", step: "undeliverable address", id: "31" }, BY);

            expect(clearFlag).toHaveBeenCalledWith({ where: { id: 31, emailUndeliverableAt: flaggedAt }, data: { emailUndeliverableAt: null } });
            expect(dismissals).toEqual([{ library: "email addresses", step: "undeliverable address", itemId: "31", failedAt: flaggedAt, dismissedById: 5 }]);
        });

        it("has nothing to retry", async () => {
            await expect(retryProblem({ library: "email addresses", step: "undeliverable address", id: "31" }, { userId: 5, username: null })).rejects.toMatchObject({ status: 409 });
        });
    });

    describe("a mail intake alert", () => {
        const alert = { id: "4", step: "mail backlog growing", href: "/receipts/mail", failedAt: hoursAgo(2), alert: true as const, detail: "Receipt mail: 120 emails are waiting to be taken in, up from 80 after the last run. Run a catch-up from the mail page, or check the daily run is finishing." };

        it("is listed with its line, and the receipt library stamps its dismissal after the audit row", async () => {
            receipt.stuckItems.mockResolvedValue([alert]);
            expect((await getProblems()).items).toEqual([{ ...alert, library: "receipt" }]);

            await dismissProblem({ library: "receipt", step: "mail backlog growing", id: "4" }, BY);

            expect(receipt.dismissStuckItem).toHaveBeenCalledWith({ step: "mail backlog growing", id: "4" });
            expect(auditCreate.mock.invocationCallOrder[0]).toBeLessThan(receipt.dismissStuckItem.mock.invocationCallOrder[0]);
            expect((await getProblems()).items).toEqual([]);
        });

        it("leaves nothing dismissed when the receipt library refuses the dismissal", async () => {
            receipt.stuckItems.mockResolvedValue([alert]);
            receipt.dismissStuckItem.mockRejectedValueOnce(new ServiceError(404, "No such mail intake alert"));
            prisma.$transaction = jest.fn().mockImplementation(async (fn: (client: typeof tx) => Promise<unknown>) => {
                const before = dismissals.length;
                try {
                    return await fn(tx);
                } catch (err) {
                    dismissals.length = before;
                    throw err;
                }
            });

            await expect(dismissProblem({ library: "receipt", step: "mail backlog growing", id: "4" }, BY)).rejects.toMatchObject({ status: 404 });
            expect(dismissals).toEqual([]);
        });
    });

    it("answers 404 with no audit row when a concurrent press dismissed it first", async () => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        findDismissals.mockResolvedValueOnce([]);
        dismissals.push({ library: "expense", step: "intake", itemId: "e1", failedAt: hoursAgo(30), dismissedById: 7 });
        await expect(dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Handled")).rejects.toMatchObject({ status: 404 });
        expect(auditCreate).not.toHaveBeenCalled();
    });

    it("lists the item again once it fails again later", async () => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        await dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Handled");
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(2)));
        expect((await getProblems()).items).toEqual([expect.objectContaining({ library: "expense", id: "e1", failedAt: hoursAgo(2) })]);
    });

    it("answers 404 for an item not listed, an already dismissed one, or a library not on the list", async () => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        await expect(dismissProblem({ library: "expense", step: "intake", id: "e2" }, BY, "Handled")).rejects.toMatchObject({ status: 404 });
        await expect(dismissProblem({ library: "expense", step: "QuickBooks posting", id: "e1" }, BY, "Handled")).rejects.toMatchObject({ status: 404 });
        await dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Handled");
        await expect(dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Handled")).rejects.toMatchObject({ status: 404 });
        await expect(dismissProblem({ library: "nowhere", step: "intake", id: "e1" }, BY, "Handled")).rejects.toMatchObject({ status: 404 });
        expect(dismissals).toHaveLength(1);
    });

    it("keeps a dismissed item out of the daily email", async () => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        await dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, "Handled");
        await sendProblemsDigest(NOW);
        expect(sendTemplated).not.toHaveBeenCalled();
    });

    it.each([["no note", undefined], ["a blank note", "   "]])("refuses to dismiss a failed step with %s, dismissing nothing", async (_what, note) => {
        expense.stuckItems.mockResolvedValue(stuck(hoursAgo(30)));
        await expect(dismissProblem({ library: "expense", step: "intake", id: "e1" }, BY, note)).rejects.toMatchObject({ status: 400 });
        expect(dismissals).toEqual([]);
        expect(auditCreate).not.toHaveBeenCalled();
        expect((await getProblems(NOW)).items).toHaveLength(1);
    });

    describe("an item a person settles on its own page", () => {
        const failedAt = hoursAgo(15 * 24);
        const APPLY = { id: "r1", step: "apply", href: "/inventory/receiving/r1", failedAt };
        const libraries: Record<string, { stuckItems: jest.Mock }> = { income, expense, gifts, "workflow mapping": mapping };
        const list = (library: string, item: StuckItem) => libraries[library].stuckItems.mockResolvedValue([item]);
        const dismissedEarlier = (library: string, step: string): Dismissal => ({ library, step, itemId: "r1", failedAt, dismissedById: 7, note: "Handled" });

        describe.each([
            ["income", { ...APPLY, step: "QuickBooks posting" }],
            ["income", { ...APPLY, step: "QuickBooks posting over cap" }],
            ["expense", { ...APPLY, step: "QuickBooks posting" }],
            ["expense", { ...APPLY, step: "QuickBooks processing" }],
            ["gifts", { ...APPLY, step: "QuickBooks posting" }],
            ["workflow mapping", { ...APPLY, settledOnPage: true as const }],
        ])("%s %o", (library, item) => {
            beforeEach(() => {
                list(library, item);
            });

            it("can't be dismissed, with or without a note", async () => {
                for (const note of ["Posted by hand", undefined]) {
                    await expect(dismissProblem({ library, step: item.step, id: item.id }, BY, note)).rejects.toMatchObject({ status: 409, message: SETTLE_ON_PAGE });
                }
                expect(dismissals).toEqual([]);
                expect(auditCreate).not.toHaveBeenCalled();
            });

            it("is not hidden by an earlier dismissal on the page, in the emails or in the count", async () => {
                dismissals = [dismissedEarlier(library, item.step)];
                expect((await getProblems(NOW)).items).toEqual([{ ...item, library }]);

                await sendProblemsDigest(NOW);
                expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
                expect(digestCtx().items).toContain(`${library}, ${item.step}: ${item.id}`);

                // Dropped by a refused retry, so the count reads this test's items.
                mapping.retryStuckItem.mockRejectedValueOnce(new Error("no"));
                await expect(retryProblem({ library: "workflow mapping", step: "apply", id: "none" }, { userId: 5, username: null })).rejects.toThrow("no");
                expect(await countProblems(NOW)).toBe(1);
            });
        });

        it("leaves a receipt still applying dismissible, and dismissed", async () => {
            list("workflow mapping", APPLY);
            await dismissProblem({ library: "workflow mapping", step: "apply", id: "r1" }, BY, "Handled");
            expect(dismissals).toHaveLength(1);
            expect((await getProblems(NOW)).items).toEqual([]);
        });
    });

    describe("an ongoing condition", () => {
        const QB = { signIn: "quickbooks", reason: null, failingSince: hoursAgo(15 * 24) };
        const acknowledged = (dismissedAt: Date): Dismissal => ({ library: "sign-in", step: "sign-in refresh", itemId: "quickbooks", failedAt: QB.failingSince, dismissedById: 5, dismissedAt });
        const nightlyStartedAt = (at: Date | null) => findPreviousRun.mockResolvedValue(at && { startedAt: at });

        beforeEach(() => findSignInFailures.mockResolvedValue([QB]));

        it("is dismissed with no note, recording who acknowledged it", async () => {
            await dismissProblem({ library: "sign-in", step: "sign-in refresh", id: "quickbooks" }, BY);
            expect(dismissals).toEqual([{ library: "sign-in", step: "sign-in refresh", itemId: "quickbooks", failedAt: QB.failingSince, dismissedById: 5 }]);
        });

        it("is hidden from the list until the next daily check, and listed again after it while still true", async () => {
            dismissals = [acknowledged(hoursAgo(2))];
            nightlyStartedAt(hoursAgo(10));
            expect((await getProblems(NOW)).items).toEqual([]);

            nightlyStartedAt(hoursAgo(1));
            expect((await getProblems(NOW)).items).toEqual([expect.objectContaining({ library: "sign-in", id: "quickbooks", alert: true })]);
        });

        it("is listed again a day after its acknowledgement when no daily check has run since", async () => {
            nightlyStartedAt(null);
            dismissals = [acknowledged(hoursAgo(23))];
            expect((await getProblems(NOW)).items).toEqual([]);
            dismissals = [acknowledged(hoursAgo(25))];
            expect((await getProblems(NOW)).items).toHaveLength(1);
        });

        it("is in the daily email when acknowledged before that night's run", async () => {
            dismissals = [acknowledged(hoursAgo(2))];
            await sendProblemsDigest(NOW);
            expect(digestCtx().items).toMatch(/^QuickBooks sign-in can't be refreshed/);
        });

        it("does not come back once fixed", async () => {
            dismissals = [acknowledged(hoursAgo(2))];
            findSignInFailures.mockResolvedValue([]);
            nightlyStartedAt(hoursAgo(1));
            expect((await getProblems(NOW)).items).toEqual([]);
            await sendProblemsDigest(NOW);
            expect(sendTemplated).not.toHaveBeenCalled();
        });

        it("is acknowledged again once listed again, restamping its dismissal", async () => {
            const now = new Date();
            dismissals = [acknowledged(new Date(now.getTime() - 30 * 3600_000))];
            nightlyStartedAt(new Date(now.getTime() - 3600_000));
            await dismissProblem({ library: "sign-in", step: "sign-in refresh", id: "quickbooks" }, BY, "Reconnecting tomorrow");

            expect(dismissals).toHaveLength(1);
            expect(dismissals[0]).toMatchObject({ note: "Reconnecting tomorrow", dismissedById: 5 });
            expect(dismissals[0].dismissedAt?.getTime()).toBeGreaterThanOrEqual(now.getTime());
            expect((await getProblems(new Date())).items).toEqual([]);
            expect(auditCreate).toHaveBeenCalledTimes(1);
        });

        it("answers 404 while its acknowledgement stands", async () => {
            dismissals = [acknowledged(new Date())];
            await expect(dismissProblem({ library: "sign-in", step: "sign-in refresh", id: "quickbooks" }, BY)).rejects.toMatchObject({ status: 404 });
        });
    });
});

describe("getProblems", () => {
    it("lists every library's stuck items, oldest first, each named by its library", async () => {
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "QuickBooks posting", href: null, failedAt: hoursAgo(5) }]);
        mapping.stuckItems.mockResolvedValue([{ id: "r1", step: "apply", href: null, failedAt: hoursAgo(50) }]);
        positionCheck.checkEmailStuckItems.mockResolvedValue([{ id: "9", step: "check email", href: "/membership-ops/roles", failedAt: hoursAgo(2) }]);
        prisma.clearanceStepFailure.findMany = jest.fn().mockResolvedValue([{ processId: 31, step: "PERSON_BG_TRIGGER", failedAt: hoursAgo(4), process: { orgMembership: { householdId: 8 } } }]);

        const { items, unread, notices } = await getProblems();

        expect(items.map((i) => [i.library, i.id])).toEqual([["workflow mapping", "r1"], ["expense", "e1"], ["membership", "31"], ["background check", "9"]]);
        expect(items[2]).toMatchObject({ step: "person background-check trigger", href: "/membership-ops/households/8" });
        expect(items[1]).toMatchObject({ step: "QuickBooks posting" });
        expect(unread).toEqual([]);
        expect(notices).toEqual([]);
    });

    it("carries a library's own lines, such as repeated reading failures", async () => {
        receipt.problemNotices.mockResolvedValue(["Receipt reading failed 3 times in the last day"]);
        expect((await getProblems()).notices).toEqual([{ text: "Receipt reading failed 3 times in the last day", href: null }]);
    });

    it("carries the catalog-error count with its link to the mapping queue", async () => {
        const line = { text: "Receipts in Matching pending because the catalog was unavailable: 2", href: "/inventory/receiving?queue=mapping" };
        mapping.problemNotices.mockResolvedValue([line]);
        expect((await getProblems()).notices).toEqual([line]);
    });

    it("has no email line while no email failed to send in the last day", async () => {
        expect((await getProblems(NOW)).notices).toEqual([]);
    });

    it("counts email sends that failed in the last day, linking to Link Status", async () => {
        windowFailures(1);

        const { notices } = await getProblems(NOW);

        expect(countEmailFailures).toHaveBeenCalledWith({
            where: { source: { in: ["email", "post-event-email"] }, timestamp: { gt: hoursAgo(24), lte: NOW }, OR: NOT_WRITTEN_RESOLVED },
        });
        expect(notices).toEqual([{ text: "Emails failed to send: 1 in the last day", href: "/system-status/links" }]);
        expect(JSON.stringify(notices)).not.toMatch(/@|subject/i);
    });

    it("leaves a note written already resolved out of the failed-email count", async () => {
        const rows = [
            { timestamp: hoursAgo(2), resolvedAt: null },
            { timestamp: hoursAgo(3), resolvedAt: hoursAgo(1) },
            { timestamp: hoursAgo(4), resolvedAt: hoursAgo(4) },
        ];
        countEmailFailures.mockImplementation(async ({ where }: { where: { OR?: unknown } }) =>
            where.OR === undefined ? 0 : rows.filter((r) => r.resolvedAt === null || r.resolvedAt > r.timestamp).length);

        const { notices } = await getProblems(NOW);

        expect(notices).toEqual([{ text: "Emails failed to send: 2 in the last day", href: "/system-status/links" }]);
    });

    it("counts failed emails still not resolved from before the window and the day before now, as a line of its own", async () => {
        windowFailures(1, 2);

        const { notices } = await getProblems(NOW);

        expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: EMAIL_SOURCES, resolvedAt: null, timestamp: { lte: hoursAgo(24) } } });
        expect(notices).toEqual([
            { text: "Emails failed to send: 1 in the last day", href: "/system-status/links" },
            { text: "Failed emails not yet resolved, older than a day: 2", href: "/system-status/links" },
        ]);
    });

    it("on the page, counts every failed email not marked resolved, a day old or more included", async () => {
        countEmailFailures.mockImplementation(async ({ where }: { where: { resolvedAt?: null; timestamp?: unknown } }) => (where.resolvedAt === null && !where.timestamp ? 3 : 0));

        const { notices } = await getProblems(NOW, { forPage: true });

        expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: { in: ["email", "post-event-email"] }, resolvedAt: null } });
        expect(notices).toContainEqual({ text: "Emails failed to send and not yet marked resolved: 3", href: "/system-status/links" });
    });

    it("names each agreement file that failed the nightly check, linking to System status", async () => {
        findAgreementFileFailures.mockResolvedValue([
            { context: { document: "MEMBERSHIP", version: 8, s3Key: "agreements/membership/8.pdf", problem: "changed", detail: "no longer matches" } },
        ]);

        const { notices } = await getProblems(NOW);

        expect(findAgreementFileFailures).toHaveBeenCalledWith(expect.objectContaining({ where: { source: "agreement-file", resolvedAt: null } }));
        expect(notices).toEqual([{ text: "Membership agreement version 8 failed the nightly file check: the file has changed", href: "/system-status" }]);
    });

    it("names email as unread when its failures cannot be counted", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        countEmailFailures.mockRejectedValue(new Error("db down"));
        expect(await getProblems(NOW)).toMatchObject({ unread: ["email"], notices: [] });
    });

    it("names a library whose lines cannot be read", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        receipt.problemNotices.mockRejectedValue(new Error("db down"));
        expect(await getProblems()).toMatchObject({ unread: ["receipt"], notices: [] });
    });

    it("names a library whose read fails and still lists the others", async () => {
        const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
        gifts.stuckItems.mockRejectedValue(new Error("db down"));
        receipt.stuckItems.mockResolvedValue([{ id: "x", step: "flow", href: null, failedAt: hoursAgo(1) }]);

        const { items, unread } = await getProblems();

        expect(unread).toEqual(["gifts"]);
        expect(items).toHaveLength(1);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining("gifts"), expect.any(Error));
    });

    it("skips a library with no database configured", async () => {
        delete process.env.LOCAL_INVENTORY_DATABASE_URL;
        await getProblems();
        expect(inventory.stuckItems).not.toHaveBeenCalled();
    });
});

describe("countProblems", () => {
    // The count is cached across calls, so each test reads at its own time, well past the last one's cache.
    let at = NOW.getTime();
    const later = () => new Date((at += 10 * PROBLEMS_COUNT_TTL_MS));
    const ago = (now: Date, h: number) => new Date(now.getTime() - h * 3600_000);

    it("counts items, alerts included, stuck more than a day, and nothing younger", async () => {
        const now = later();
        expense.stuckItems.mockResolvedValue([
            { id: "old", step: "QuickBooks posting", href: null, failedAt: ago(now, 25) },
            { id: "fresh", step: "QuickBooks posting", href: null, failedAt: ago(now, 23) },
        ]);
        receipt.stuckItems.mockResolvedValue([
            { id: "old-alert", step: "mail intake", href: null, failedAt: ago(now, 30), alert: true },
            { id: "fresh-alert", step: "mail intake", href: null, failedAt: ago(now, 1), alert: true },
        ]);

        expect(await countProblems(now)).toBe(2);
    });

    it("leaves a dismissed item out", async () => {
        const now = later();
        const failedAt = ago(now, 48);
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "intake", href: null, failedAt }, { id: "e2", step: "intake", href: null, failedAt }]);
        dismissals = [{ library: "expense", step: "intake", itemId: "e1", failedAt, dismissedById: 5 }];

        expect(await countProblems(now)).toBe(1);
    });

    it("leaves count lines out, the Shopify reader's and failed emails included", async () => {
        const now = later();
        scheduledReadState.mockResolvedValue({ latestStatus: "FAILED", latestError: "boom", lastCompletedAt: ago(now, 72) });
        countEmailFailures.mockResolvedValue(4);
        receipt.problemNotices.mockResolvedValue(["Receipt reading failed 3 times in the last day"]);

        expect(await countProblems(now)).toBe(0);
    });

    it("reuses one read inside the cache window and reads again after it", async () => {
        const now = later();
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "QuickBooks posting", href: null, failedAt: ago(now, 48) }]);

        expect(await countProblems(now)).toBe(1);
        expense.stuckItems.mockResolvedValue([]);
        expect(await countProblems(new Date(now.getTime() + PROBLEMS_COUNT_TTL_MS - 1))).toBe(1);
        expect(expense.stuckItems).toHaveBeenCalledTimes(1);

        expect(await countProblems(new Date(now.getTime() + PROBLEMS_COUNT_TTL_MS))).toBe(0);
        expect(expense.stuckItems).toHaveBeenCalledTimes(2);
        at += PROBLEMS_COUNT_TTL_MS;
    });

    it("counts one for each library whose items cannot be read", async () => {
        const now = later();
        jest.spyOn(console, "error").mockImplementation(() => {});
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "QuickBooks posting", href: null, failedAt: ago(now, 48) }]);
        gifts.stuckItems.mockRejectedValue(new Error("db down"));
        income.stuckItems.mockRejectedValue(new Error("db down"));

        expect(await countProblems(now)).toBe(3);
    });

    it("reads no count lines", async () => {
        const now = later();

        expect(await countProblems(now)).toBe(0);
        expect(receipt.stuckItems).toHaveBeenCalled();
        expect(receipt.problemNotices).not.toHaveBeenCalled();
        expect(mapping.problemNotices).not.toHaveBeenCalled();
        expect(countEmailFailures).not.toHaveBeenCalled();
        expect(scheduledReadState).not.toHaveBeenCalled();
        expect(cronScheduleProblems).not.toHaveBeenCalled();
    });

    it("reads again after a retry inside the cache window", async () => {
        const now = later();
        const failedAt = ago(now, 48);
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "QuickBooks posting", href: null, failedAt }]);
        expect(await countProblems(now)).toBe(1);

        expense.retryStuckItem.mockImplementationOnce(async () => expense.stuckItems.mockResolvedValue([]));
        await retryProblem({ library: "expense", step: "QuickBooks posting", id: "e1" }, { userId: 5, username: "admin" });

        expect(await countProblems(new Date(now.getTime() + 1))).toBe(0);
        at += PROBLEMS_COUNT_TTL_MS;
    });

    it("reads again after a failed retry inside the cache window", async () => {
        const now = later();
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "QuickBooks posting", href: null, failedAt: ago(now, 48) }]);
        expect(await countProblems(now)).toBe(1);

        expense.retryStuckItem.mockRejectedValueOnce(new Error("still failing"));
        await expect(retryProblem({ library: "expense", step: "QuickBooks posting", id: "e1" }, { userId: 5, username: "admin" })).rejects.toThrow("still failing");

        expect(await countProblems(new Date(now.getTime() + 1))).toBe(1);
        expect(expense.stuckItems).toHaveBeenCalledTimes(2);
        at += PROBLEMS_COUNT_TTL_MS;
    });

    it("reads again after a dismissal inside the cache window", async () => {
        const now = later();
        const failedAt = ago(now, 48);
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "intake", href: null, failedAt }]);
        expect(await countProblems(now)).toBe(1);

        await dismissProblem({ library: "expense", step: "intake", id: "e1" }, { userId: 5 }, "Handled");

        expect(await countProblems(new Date(now.getTime() + 1))).toBe(0);
        at += PROBLEMS_COUNT_TTL_MS;
    });

    it("does not keep a failed read", async () => {
        const now = later();
        findDismissals.mockRejectedValueOnce(new Error("db down"));
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "QuickBooks posting", href: null, failedAt: ago(now, 48) }]);

        await expect(countProblems(now)).rejects.toThrow("db down");
        expect(await countProblems(now)).toBe(1);
    });
});

describe("the Shopify reader's line", () => {
    const PAYMENTS = "/finance-ops/payments";
    const readerLines = async () => (await getProblems(NOW)).notices.filter((n) => n.href === PAYMENTS);

    it("has no line while the mirror is not configured", async () => {
        scheduledReadState.mockResolvedValue(null);
        expect(await readerLines()).toEqual([]);
    });

    it("has no line after a fresh completed scheduled read", async () => {
        scheduledReadState.mockResolvedValue({ latestStatus: "COMPLETED", lastCompletedAt: hoursAgo(3) });
        expect(await readerLines()).toEqual([]);
    });

    it("has no line at exactly the staleness threshold", async () => {
        scheduledReadState.mockResolvedValue({ latestStatus: "COMPLETED", lastCompletedAt: new Date(NOW.getTime() - SHOPIFY_READ_STALE_AFTER_MS) });
        expect(await readerLines()).toEqual([]);
    });

    it("lists the store copy's age once the last completed read is past the threshold", async () => {
        scheduledReadState.mockResolvedValue({ latestStatus: "COMPLETED", lastCompletedAt: hoursAgo(30.5) });
        expect(await readerLines()).toEqual([{ text: "Shopify store copy is 30 hours old", href: PAYMENTS }]);
    });

    const failedLines = async () => (await getProblems(NOW)).notices.filter((n) => n.href === SHOPIFY_READER_DIAGNOSTICS_HREF);

    it.each([
        ["FAILED", "Shopify daily read failed"],
        ["ABANDONED", "Shopify daily read was cut off before it finished"],
    ])("lists a latest scheduled read that ended %s with s-read's error, linked to the diagnostics", async (status, what) => {
        scheduledReadState.mockResolvedValue({ latestStatus: status, latestError: "Shopify GraphQL error: Access denied", lastCompletedAt: hoursAgo(3) });
        expect(await failedLines()).toEqual([{ text: `${what}: Shopify GraphQL error: Access denied`, href: SHOPIFY_READER_DIAGNOSTICS_HREF }]);
        expect(await readerLines()).toEqual([]);
    });

    it("says only that the read was cut off when s-read recorded no error", async () => {
        scheduledReadState.mockResolvedValue({ latestStatus: "ABANDONED", latestError: null, lastCompletedAt: hoursAgo(3) });
        expect(await failedLines()).toEqual([{ text: "Shopify daily read was cut off before it finished", href: SHOPIFY_READER_DIAGNOSTICS_HREF }]);
    });

    it("cuts a long error short; the diagnostics show all of it", async () => {
        const error = "x".repeat(SHOPIFY_READ_ERROR_MAX_CHARS + 50);
        scheduledReadState.mockResolvedValue({ latestStatus: "FAILED", latestError: error, lastCompletedAt: hoursAgo(3) });
        expect((await failedLines())[0].text).toBe(`Shopify daily read failed: ${"x".repeat(SHOPIFY_READ_ERROR_MAX_CHARS)}…`);
    });

    it("lists a reader that has never completed a scheduled read", async () => {
        scheduledReadState.mockResolvedValue({ latestStatus: null, lastCompletedAt: null });
        expect(await readerLines()).toEqual([{ text: "Shopify store copy has never been read", href: PAYMENTS }]);
    });

    it("names the reader as unread when its runs cannot be read", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        scheduledReadState.mockRejectedValue(new Error("db down"));
        expect(await getProblems(NOW)).toMatchObject({ unread: ["Shopify reader"], notices: [] });
    });

    it("reaches the daily email", async () => {
        scheduledReadState.mockResolvedValue({ latestStatus: "FAILED", latestError: "Access denied", lastCompletedAt: hoursAgo(3) });

        await sendProblemsDigest(NOW);

        expect(digestCtx().items).toContain("Shopify daily read failed: Access denied");
    });
});

describe("the unpaid Shopify payouts line", () => {
    const PAYOUTS = "/income/payouts";
    const payoutLines = async () => (await getProblems(NOW)).notices.filter((n) => n.href === PAYOUTS);
    const payout = (gid: string, issuedAt: string, status: string) => ({ payoutGid: gid, issuedAt: new Date(issuedAt), status, netCents: 100, currency: "USD", source: null });

    it("asks for the payouts as of the run's own time", async () => {
        await getProblems(NOW);
        expect(unpaidPayoutsPastRereadWindow).toHaveBeenCalledWith(NOW);
    });

    it("has no line when every payout is paid or still within the re-read window", async () => {
        expect(await payoutLines()).toEqual([]);
    });

    it("lists each unpaid payout by its issue date and status, with no error text", async () => {
        unpaidPayoutsPastRereadWindow.mockResolvedValue([payout("p1", "2026-10-01T18:00:00Z", "IN_TRANSIT"), payout("p2", "2026-10-03T18:00:00Z", "SCHEDULED")]);
        expect(await payoutLines()).toEqual([
            { text: "Shopify payout of Oct 1, 2026 still in transit after 30 days", href: PAYOUTS },
            { text: "Shopify payout of Oct 3, 2026 still scheduled after 30 days", href: PAYOUTS },
        ]);
    });

    it("dates each payout in the org's configured zone", async () => {
        resolveDisplayTimezone.mockResolvedValue("Asia/Tokyo");
        unpaidPayoutsPastRereadWindow.mockResolvedValue([payout("p1", "2026-10-01T18:00:00Z", "IN_TRANSIT")]);
        expect(await payoutLines()).toEqual([{ text: "Shopify payout of Oct 2, 2026 still in transit after 30 days", href: PAYOUTS }]);
    });

    it("says so when a payout has no status", async () => {
        unpaidPayoutsPastRereadWindow.mockResolvedValue([payout("p1", "2026-10-01T18:00:00Z", "")]);
        expect(await payoutLines()).toEqual([{ text: "Shopify payout of Oct 1, 2026 still with no status after 30 days", href: PAYOUTS }]);
    });

    it(`gives one count line naming the oldest when more than ${UNPAID_PAYOUT_LINES_MAX} are unpaid`, async () => {
        const many = Array.from({ length: UNPAID_PAYOUT_LINES_MAX + 1 }, (_, i) => payout(`p${i}`, `2026-09-${String(i + 10)}T18:00:00Z`, "IN_TRANSIT"));
        unpaidPayoutsPastRereadWindow.mockResolvedValue(many);
        expect(await payoutLines()).toEqual([{ text: `${many.length} Shopify payouts still not paid after 30 days, oldest Sep 10, 2026`, href: PAYOUTS }]);
    });

    it("names the payouts as unread when they cannot be read", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        unpaidPayoutsPastRereadWindow.mockRejectedValue(new Error("db down"));
        expect(await getProblems(NOW)).toMatchObject({ unread: ["Shopify payouts"], notices: [] });
    });

    it("reaches the daily email", async () => {
        unpaidPayoutsPastRereadWindow.mockResolvedValue([payout("p1", "2026-10-01T18:00:00Z", "IN_TRANSIT")]);

        await sendProblemsDigest(NOW);

        expect(digestCtx().items).toContain("Shopify payout of Oct 1, 2026 still in transit after 30 days");
    });
});

describe("the upcoming check lapses line", () => {
    const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const lapseSettings = { orgMembershipYearBoundary: day("2000-09-01"), bgRecheckMonths: 24 };
    const adult = { dateOfBirth: day("1980-01-01"), isDeclaredAdult: false };
    const findPeople = jest.fn();
    const lapseLines = async () => (await getProblems(NOW, { forPage: true })).notices.filter((n) => n.href === UPCOMING_LAPSES_HREF);

    beforeEach(() => {
        findSettings.mockResolvedValue(lapseSettings);
        // The flagged-address source reads people too; it finds none here.
        prisma.person.findMany = jest.fn().mockImplementation((args: { where?: { emailUndeliverableAt?: unknown } }) => (args.where?.emailUndeliverableAt ? Promise.resolve([]) : findPeople(args)));
        findPeople.mockResolvedValue([
            { id: 1, name: "A", householdId: 10, ...adult, lastBackgroundCheck: day("2025-07-10") },
            { id: 2, name: "B", householdId: 11, ...adult, lastBackgroundCheck: day("2025-08-31") },
            { id: 3, name: "C", householdId: 12, ...adult, lastBackgroundCheck: day("2026-01-01") },
        ]);
    });

    it("counts the adults the compliance page lists, linking to that list, with no names", async () => {
        const today = day("2027-06-15");
        orgToday.mockResolvedValue(today);
        const view = await upcomingCheckLapses(prisma, lapseSettings, today);

        expect(view.policySet && view.people.length).toBe(2);
        expect(await lapseLines()).toEqual([{ text: "2 adults' background checks lapse on Sep 1, 2027", href: UPCOMING_LAPSES_HREF }]);
    });

    it("reads one adult in the singular", async () => {
        orgToday.mockResolvedValue(day("2027-06-15"));
        findPeople.mockResolvedValue([{ id: 1, name: "A", householdId: 10, ...adult, lastBackgroundCheck: day("2025-07-10") }]);
        expect((await lapseLines())[0]?.text).toBe("1 adult's background check lapses on Sep 1, 2027");
    });

    it("shows from exactly three months before the boundary", async () => {
        orgToday.mockResolvedValue(day("2027-06-01"));
        expect(await lapseLines()).toHaveLength(1);
    });

    it("shows nothing the day before the window opens, without reading anyone", async () => {
        orgToday.mockResolvedValue(day("2027-05-31"));
        expect(await lapseLines()).toEqual([]);
        expect(findPeople).not.toHaveBeenCalled();
    });

    it("shows nothing on the boundary day, when the next boundary is a year out", async () => {
        orgToday.mockResolvedValue(day("2027-09-01"));
        expect(await lapseLines()).toEqual([]);
    });

    it("shows nothing while the recheck window or the boundary is unset", async () => {
        orgToday.mockResolvedValue(day("2027-06-15"));
        findSettings.mockResolvedValue({ ...lapseSettings, bgRecheckMonths: 0 });
        expect(await lapseLines()).toEqual([]);
        findSettings.mockResolvedValue({ ...lapseSettings, orgMembershipYearBoundary: null });
        expect(await lapseLines()).toEqual([]);
    });

    it("shows nothing when no check lapses at the boundary", async () => {
        orgToday.mockResolvedValue(day("2027-06-15"));
        findPeople.mockResolvedValue([]);
        expect(await lapseLines()).toEqual([]);
    });

    it("never reaches the daily email", async () => {
        orgToday.mockResolvedValue(day("2027-06-15"));
        expect((await getProblems(NOW)).notices).toEqual([]);
        await sendProblemsDigest(NOW);
        expect(findPeople).not.toHaveBeenCalled();
        expect(sendTemplated).not.toHaveBeenCalled();
    });
});

describe("sendProblemsDigest", () => {
    it("emails the calling run's own failures, which no run record holds yet", async () => {
        await sendProblemsDigest(NOW, [{ text: "Nightly close could not check out visit 7, person 3" }]);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(digestCtx().items).toBe("Nightly close could not check out visit 7, person 3");
    });

    it("copies the Board the same night when a tonight line is marked for the Board", async () => {
        await sendProblemsDigest(NOW, [
            { text: "Nightly close could not check out visit 7, person 3" },
            { text: "Membership agreement request to the Rivera household sent Nov 1, 2026 has gone 30 days unsigned", board: true },
        ]);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
        expect(digestCtx().items).toBe("Nightly close could not check out visit 7, person 3\nMembership agreement request to the Rivera household sent Nov 1, 2026 has gone 30 days unsigned");
    });

    describe("on a second run the same night", () => {
        beforeEach(() => {
            findPreviousRun.mockResolvedValue({ startedAt: hoursAgo(2) });
            currentPostingWarnings.mockResolvedValue([{ lane: "income", cause: "throttled", text: "QuickBooks throttled the income run 3 runs in a row." }]);
        });

        it("sends nothing more when it has no lines of its own", async () => {
            await sendProblemsDigest(NOW);
            expect(sendTemplated).not.toHaveBeenCalled();
        });

        it("sends when it found something itself", async () => {
            await sendProblemsDigest(NOW, [{ text: "Nightly close could not check out visit 7, person 3" }]);
            expect(digestCtx().items).toMatch(/^Nightly close could not check out visit 7, person 3/);
        });
    });

    it("sends the next night's email after a run the night before", async () => {
        findPreviousRun.mockResolvedValue({ startedAt: hoursAgo(24) });
        currentPostingWarnings.mockResolvedValue([{ lane: "income", cause: "throttled", text: "QuickBooks throttled the income run 3 runs in a row." }]);
        await sendProblemsDigest(NOW);
        expect(digestCtx().items).toBe("QuickBooks posting: QuickBooks throttled the income run 3 runs in a row.");
    });

    it("emails the QuickBooks posting warnings in force, whichever run went first", async () => {
        currentPostingWarnings.mockResolvedValue([{ lane: "income", cause: "throttled", text: "QuickBooks throttled the income run 3 runs in a row." }]);
        await sendProblemsDigest(NOW);
        expect(digestCtx().items).toBe("QuickBooks posting: QuickBooks throttled the income run 3 runs in a row.");
    });

    it("still sends when the QuickBooks posting warnings can't be read", async () => {
        currentPostingWarnings.mockRejectedValue(new Error("db down"));
        jest.spyOn(console, "error").mockImplementation(() => {});
        await sendProblemsDigest(NOW, [{ text: "Nightly close could not check out visit 7, person 3" }]);
        expect(digestCtx().items).toBe("Nightly close could not check out visit 7, person 3");
    });

    it("emails a mail intake alert by its line as soon as it is raised, without copying the Board", async () => {
        const line = "Receipt mail: at least 120 emails are waiting to be taken in, up from 80 after the last run. Run a catch-up from the mail page, or check the daily run is finishing.";
        receipt.stuckItems.mockResolvedValue([{ id: "4", step: "mail backlog growing", href: "/receipts/mail", failedAt: hoursAgo(1), alert: true, detail: line }]);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(digestCtx().items).toBe(line);
    });

    it("emails both mail intake alerts, and copies the Board once one has been listed two weeks", async () => {
        receipt.stuckItems.mockResolvedValue([
            { id: "3", step: "mail history expired", href: "/receipts/mail", failedAt: hoursAgo(15 * 24), alert: true, detail: "expired line" },
            { id: "4", step: "mail backlog growing", href: "/receipts/mail", failedAt: hoursAgo(1), alert: true, detail: "backlog line" },
        ]);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
        expect(digestCtx().items).toBe("expired line\nbacklog line");
    });

    it("names a mail intake alert with no line by its step and id", async () => {
        receipt.stuckItems.mockResolvedValue([{ id: "4", step: "mail backlog growing", href: "/receipts/mail", failedAt: hoursAgo(1), alert: true }]);
        await sendProblemsDigest(NOW);
        expect(digestCtx().items).toMatch(/^receipt, mail backlog growing: 4, raised /);
    });

    it("emails a mail intake alert acknowledged before tonight's run while the library still lists it", async () => {
        receipt.stuckItems.mockResolvedValue([{ id: "4", step: "mail backlog growing", href: "/receipts/mail", failedAt: hoursAgo(3), alert: true, detail: "backlog line" }]);
        dismissals = [{ library: "receipt", step: "mail backlog growing", itemId: "4", failedAt: hoursAgo(3), dismissedById: 5, dismissedAt: hoursAgo(2) }];
        await sendProblemsDigest(NOW);
        expect(digestCtx().items).toBe("backlog line");
    });

    it("sends nothing while nothing has been stuck more than a day", async () => {
        receipt.stuckItems.mockResolvedValue([{ id: "x", step: "flow", href: null, failedAt: hoursAgo(23) }]);
        await sendProblemsDigest(NOW);
        expect(sendTemplated).not.toHaveBeenCalled();
    });

    it("emails the alert address the items stuck more than a day", async () => {
        receipt.stuckItems.mockResolvedValue([
            { id: "old", step: "flow", href: null, failedAt: hoursAgo(30) },
            { id: "new", step: "flow", href: null, failedAt: hoursAgo(2) },
        ]);

        await sendProblemsDigest(NOW);

        expect(sendTemplated).toHaveBeenCalledTimes(1);
        const [key, to] = jest.mocked(sendTemplated).mock.calls[0];
        const ctx = digestCtx();
        expect(key).toBe("ops.problemsDigest");
        expect(to).toBe("sysadmins@example.org");
        expect(ctx.count).toBe("1");
        expect(ctx.items).toContain("old");
        expect(ctx.items).not.toContain("new");
    });

    it("emails the alert address a library's line on its own, without copying the Board", async () => {
        receipt.problemNotices.mockResolvedValue(["Receipt reading failed 3 times in the last day"]);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(digestCtx().items).toBe("Receipt reading failed 3 times in the last day");
        expect(jest.mocked(sendTemplated).mock.calls).toHaveLength(1);
    });

    it("emails the alert address a failed email send on its own, as a count with no recipient or subject", async () => {
        windowFailures(1);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(digestCtx().items).toBe("Emails failed to send: 1 in the last day");
    });

    it("emails the alert address the sources that could not be read, without the error text", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        countEmailFailures.mockRejectedValue(new Error("db down"));
        gifts.stuckItems.mockRejectedValue(new Error("db down"));

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(digestCtx().items).toBe("Could not read the stuck items in gifts.\nFailed email sends could not be counted.");
    });

    it("copies the Board once anything has been stuck more than two weeks", async () => {
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "intake", href: null, failedAt: hoursAgo(15 * 24) }]);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
    });

    it("sends a scheduled job that has never run once it is late", async () => {
        jest.mocked(getCronJobStatuses).mockResolvedValue([{ job: "qbo-posting", lastSuccessAt: null, stale: true }]);

        await sendProblemsDigest(NOW);

        expect(digestCtx().items).toBe("Scheduled job qbo-posting: has never run");
    });

    it("sends the lines about the job schedules themselves", async () => {
        jest.mocked(cronScheduleProblems).mockReturnValueOnce(["Scheduled job bg-settle: CRON_SCHEDULES schedules it but there is no such route"]);

        await sendProblemsDigest(NOW);

        expect(digestCtx().items).toBe("Scheduled job bg-settle: CRON_SCHEDULES schedules it but there is no such route");
    });

    it("lists a route with no schedule on the page only, so it alone sends no email", async () => {
        const line = "Scheduled job pending-participants: has a route but no schedule in CRON_SCHEDULES";
        jest.mocked(unscheduledCronRoutes).mockReturnValueOnce([line]);

        await sendProblemsDigest(NOW);
        expect(sendTemplated).not.toHaveBeenCalled();
        expect((await getProblems(NOW, { forPage: true })).notices).toContainEqual({ text: line, href: null });
    });

    it("counts a job that has not run on time", async () => {
        jest.mocked(getCronJobStatuses).mockResolvedValue([{ job: "qbo-posting", lastSuccessAt: hoursAgo(72), stale: true }]);

        await sendProblemsDigest(NOW);

        const ctx = digestCtx();
        expect(ctx.items).toContain("qbo-posting");
    });

    it("sends a job whose latest run reported failures, without its error text", async () => {
        jest.mocked(getCronJobStatuses).mockResolvedValue([
            { job: "reconcile-shopify", lastSuccessAt: hoursAgo(2), stale: false, lastError: "1 item(s) failed", lastErrorAt: hoursAgo(2) },
        ]);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(digestCtx().items).toMatch(/^Scheduled job reconcile-shopify: last run reported failures, /);
        expect(digestCtx().items).not.toContain("item(s) failed");
    });

    it("sends a job that has never completed a run", async () => {
        jest.mocked(getCronJobStatuses).mockResolvedValue([
            { job: "new-job", lastSuccessAt: null, stale: false, lastError: "boom", lastErrorAt: hoursAgo(1) },
        ]);

        await sendProblemsDigest(NOW);

        expect(digestCtx().items).toMatch(/^Scheduled job new-job: last run reported failures, /);
    });

    it("gives a late job's last run in the org's configured zone", async () => {
        resolveDisplayTimezone.mockResolvedValue("Asia/Tokyo");
        jest.mocked(getCronJobStatuses).mockResolvedValue([{ job: "nightly", lastSuccessAt: hoursAgo(72), stale: true }]);

        await sendProblemsDigest(NOW);

        expect(digestCtx().items).toMatch(/^Scheduled job nightly: last ran Nov 5, 2026, 5:00\sPM$/);
    });

    it("sends nothing for a job once a later run is clean", async () => {
        jest.mocked(getCronJobStatuses).mockResolvedValue([{ job: "reconcile-shopify", lastSuccessAt: hoursAgo(1), stale: false }]);
        await sendProblemsDigest(NOW);
        expect(sendTemplated).not.toHaveBeenCalled();
    });

    it("lists a job that is late and failing once, as late", async () => {
        jest.mocked(getCronJobStatuses).mockResolvedValue([
            { job: "nightly", lastSuccessAt: hoursAgo(72), stale: true, lastError: "boom", lastErrorAt: hoursAgo(1) },
        ]);

        await sendProblemsDigest(NOW);

        expect(digestCtx().count).toBe("1");
        expect(digestCtx().items).toMatch(/^Scheduled job nightly: last ran /);
    });

    it("an unset list sends nothing, with no fallback to another list", async () => {
        findSettings.mockResolvedValue({ financeAlertEmailAddress: "finance@example.org", sysadminEmailAddress: " ", boardEmailAddress: null });
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "intake", href: null, failedAt: hoursAgo(20 * 24) }]);

        await sendProblemsDigest(NOW);

        expect(sendTemplated).not.toHaveBeenCalled();
    });

    describe("a job that has never completed a run", () => {
        beforeEach(() => {
            jest.mocked(getCronJobStatuses).mockResolvedValue([
                { job: "new-job", lastSuccessAt: null, stale: false, lastError: "boom", lastErrorAt: hoursAgo(1) },
            ]);
        });

        it("copies the Board once it first ran more than two weeks ago", async () => {
            firstRuns.mockResolvedValue([{ job: "new-job", _min: { startedAt: hoursAgo(15 * 24) } }]);

            await sendProblemsDigest(NOW);

            expect(firstRuns).toHaveBeenCalledWith(expect.objectContaining({ where: { job: { in: ["new-job"] } } }));
            expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org", "board@example.org"]);
        });

        it("does not copy the Board while it first ran less than two weeks ago", async () => {
            firstRuns.mockResolvedValue([{ job: "new-job", _min: { startedAt: hoursAgo(13 * 24) } }]);

            await sendProblemsDigest(NOW);

            expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        });

        it("still emails the sysadmin list when its first run can't be read", async () => {
            jest.spyOn(console, "error").mockImplementation(() => undefined);
            firstRuns.mockRejectedValue(new Error("db down"));

            await sendProblemsDigest(NOW);

            expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        });
    });

    describe("the failed-email count", () => {
        const runStartedAt = hoursAgo(1);

        it("sends on an unresolved failure from before the window alone, every night until it is resolved", async () => {
            findPreviousRun.mockResolvedValue({ startedAt: hoursAgo(25) });
            windowFailures(0, 1);

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: EMAIL_SOURCES, resolvedAt: null, timestamp: { lte: hoursAgo(25) } } });
            expect(digestCtx().items).toBe("Failed emails not yet resolved, older than a day: 1");
        });

        it("counts as older only failures from before the window, when the window reaches back more than a day", async () => {
            const previousStart = hoursAgo(73);
            findPreviousRun.mockResolvedValue({ startedAt: previousStart });

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: EMAIL_SOURCES, resolvedAt: null, timestamp: { lte: previousStart } } });
        });

        it("counts from the start of the previous nightly run to the start of this one", async () => {
            const previousStart = hoursAgo(30);
            findPreviousRun.mockResolvedValue({ startedAt: previousStart });
            windowFailures(2);

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(findPreviousRun).toHaveBeenCalledWith(expect.objectContaining({ where: { job: "nightly", startedAt: { lt: runStartedAt } } }));
            expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: { in: ["email", "post-event-email"] }, timestamp: { gt: previousStart, lte: runStartedAt }, OR: NOT_WRITTEN_RESOLVED } });
            expect(digestCtx().items).toBe("Emails failed to send: 2 since the last daily email");
        });

        it("counts from the first run of the previous night when a second run that night sent no email", async () => {
            const firstRun = hoursAgo(26);
            findPreviousRun.mockResolvedValueOnce({ startedAt: hoursAgo(24) }).mockResolvedValueOnce({ startedAt: firstRun });
            windowFailures(1);

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(findPreviousRun).toHaveBeenLastCalledWith(expect.objectContaining({ where: { job: "nightly", startedAt: { gte: hoursAgo(36), lte: hoursAgo(24) } } }));
            expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: { in: ["email", "post-event-email"] }, timestamp: { gt: firstRun, lte: runStartedAt }, OR: NOT_WRITTEN_RESOLVED } });
        });

        it("counts the day before this run when no earlier nightly run is recorded", async () => {
            windowFailures(1);

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: { in: ["email", "post-event-email"] }, timestamp: { gt: new Date(runStartedAt.getTime() - 24 * 3600_000), lte: runStartedAt }, OR: NOT_WRITTEN_RESOLVED } });
            expect(digestCtx().items).toBe("Emails failed to send: 1 in the last day");
        });

        it("counts the day before this run when the previous run can't be read", async () => {
            jest.spyOn(console, "error").mockImplementation(() => undefined);
            findPreviousRun.mockRejectedValue(new Error("db down"));
            windowFailures(1);

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(digestCtx().items).toBe("Emails failed to send: 1 in the last day");
        });

        it("counts from the previous run when that night's first run can't be read", async () => {
            jest.spyOn(console, "error").mockImplementation(() => undefined);
            const previousStart = hoursAgo(25);
            findPreviousRun.mockResolvedValueOnce({ startedAt: previousStart }).mockRejectedValueOnce(new Error("db down"));
            windowFailures(1);

            await sendProblemsDigest(NOW, [], runStartedAt);

            expect(countEmailFailures).toHaveBeenCalledWith({ where: { source: EMAIL_SOURCES, timestamp: { gt: previousStart, lte: runStartedAt }, OR: NOT_WRITTEN_RESOLVED } });
            expect(digestCtx().items).toBe("Emails failed to send: 1 since the last daily email");
        });
    });

    it("logs a due Board copy that is skipped because no Board address is set", async () => {
        findSettings.mockResolvedValue({ financeAlertEmailAddress: "finance@example.org", sysadminEmailAddress: "sysadmins@example.org", boardEmailAddress: null });
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "intake", href: null, failedAt: hoursAgo(15 * 24) }]);

        await sendProblemsDigest(NOW);

        expect(jest.mocked(sendTemplated).mock.calls.map((c) => c[1])).toEqual(["sysadmins@example.org"]);
        expect(logBackendError).toHaveBeenCalledWith(
            expect.objectContaining({ message: "Email not sent: The Board address is not set (Settings → Email)" }),
            "emailList",
            { list: "board", key: "ops.problemsDigest" },
        );
    });

    it("never throws", async () => {
        const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
        jest.mocked(getCronJobStatuses).mockRejectedValue(new Error("db down"));
        await expect(sendProblemsDigest(NOW)).resolves.toBeUndefined();
        expect(logged).toHaveBeenCalledWith("[problems] daily email failed:", expect.any(Error));
    });

    it("never throws when the list read fails", async () => {
        const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
        findSettings.mockRejectedValue(new Error("db down"));
        expense.stuckItems.mockResolvedValue([{ id: "e1", step: "intake", href: null, failedAt: hoursAgo(20 * 24) }]);
        await expect(sendProblemsDigest(NOW)).resolves.toBeUndefined();
        expect(sendTemplated).not.toHaveBeenCalled();
        expect(logged).toHaveBeenCalledWith("emailList sysadmin ops.problemsDigest failed:", expect.any(Error));
    });
});
