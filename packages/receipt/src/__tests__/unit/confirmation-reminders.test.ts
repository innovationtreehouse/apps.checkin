/** Which confirmation waits owe a reminder, and that a finished wait sends nothing — no database. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OutcomeMail } from "../../contract";
import { outcomeMail, ports } from "../../runtime";
import { OUTCOME_CAP, REMIND_AFTER_MS, sweepOutcomeNotices } from "../../services/outcomeNotices";

type Notice = { id: number; receiptId: string; event: string; doneAt: Date | null };
type Row = { id: string; uploadedByUserId: number; reimburseePersonId: number; uploadedAt: Date; auditLogs: Array<{ id: number; changedAt: Date }> };
const NO_ACCOUNT = 9;

/** The notices table, unique on (receiptId, event) as the database's is, and the reimbursements waiting. */
const { store } = vi.hoisted(() => ({ store: { notices: [] as Notice[], waiting: [] as Row[] } }));

vi.mock("../../db", () => ({
  db: {
    receiptOutcomeNotice: {
      findMany: vi.fn(async ({ where }: { where: { event?: unknown } }) => store.notices.filter((n) => where.event || n.doneAt === null)),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: number } }) => store.notices.find((n) => n.id === where.id)),
      createManyAndReturn: vi.fn(async ({ data }: { data: Array<{ receiptId: string; event: string }> }) => {
        const made = data
          .filter((d) => !store.notices.some((n) => n.receiptId === d.receiptId && n.event === d.event))
          .map((d, i) => ({ id: store.notices.length + i + 1, receiptId: d.receiptId, event: d.event, doneAt: null }));
        store.notices.push(...made);
        return made;
      }),
      update: vi.fn(async ({ where, data }: { where: { id: number }; data: { doneAt: Date } }) => Object.assign(store.notices.find((n) => n.id === where.id)!, data)),
    },
    receipt: {
      findMany: vi.fn(async ({ where }: { where: { id?: string } }) => store.waiting.filter((r) => !where.id || r.id === where.id)),
      findUniqueOrThrow: vi.fn(async () => ({ uploadedByUserId: 7, reimburseePersonId: 8, details: { retailer: "Acme", receiptDate: null } })),
    },
  },
}));
vi.mock("../../runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime")>()),
  getOrgId: vi.fn().mockResolvedValue("org-1"),
  outcomeMail: vi.fn(),
  ports: vi.fn(),
}));
vi.mock("../../lib/livePeople", () => ({ withLivePeople: vi.fn(async <T>(rows: T[]) => rows) }));

const post = vi.fn<OutcomeMail["post"]>();
const sent = () => post.mock.calls.map(([n]) => [n.receiptId, n.outcome]);
/** `id` waiting on `personId` for `ms`, since the audit row numbered `key`. */
const wait = (id: string, ms: number, personId = 8, key = 1): Row => {
  const since = new Date(Date.now() - ms);
  return { id, uploadedByUserId: 7, reimburseePersonId: personId, uploadedAt: since, auditLogs: [{ id: key, changedAt: since }] };
};

beforeEach(() => {
  vi.clearAllMocks();
  store.notices = [];
  store.waiting = [];
  post.mockResolvedValue(undefined);
  const withoutAccount = async (ids: number[]) => ids.filter((id) => id === NO_ACCOUNT);
  vi.mocked(outcomeMail).mockReturnValue({ post });
  vi.mocked(ports).mockReturnValue({ reimbursees: { withoutAccount } } as unknown as ReturnType<typeof ports>);
});

describe("the one-week confirmation email", () => {
  it("is owed at a week and not before, and a rerun sends nothing more", async () => {
    store.waiting = [wait("early", REMIND_AFTER_MS - 60_000), wait("due", REMIND_AFTER_MS)];
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 0, failed: 0 });
    expect(sent()).toEqual([["due", "confirmation_reminder"]]);
    expect(post.mock.calls[0].slice(1)).toEqual(["reimbursee", "receipt-outcome-due-confirmation_reminder:1-reimbursee"]);
  });

  it("is owed again by a new wait on the same receipt", async () => {
    store.waiting = [wait("r", REMIND_AFTER_MS)];
    await sweepOutcomeNotices();
    store.waiting = [wait("r", REMIND_AFTER_MS, 8, 2)];
    await sweepOutcomeNotices();
    expect(sent()).toHaveLength(2);
  });

  it("skips a person with no account, who takes no place under the cap", async () => {
    store.waiting = [
      ...Array.from({ length: OUTCOME_CAP }, (_, i) => wait(`none-${i}`, REMIND_AFTER_MS + 60_000, NO_ACCOUNT)),
      wait("due", REMIND_AFTER_MS),
    ];
    await sweepOutcomeNotices();
    expect(sent()).toEqual([["due", "confirmation_reminder"]]);
  });

  it("goes to at most OUTCOME_CAP waits a run, longest first, and to the rest on the next", async () => {
    const ids = Array.from({ length: OUTCOME_CAP + 1 }, (_, i) => `r-${i}`);
    store.waiting = ids.map((id, i) => wait(id, REMIND_AFTER_MS + (ids.length - i) * 60_000)).reverse();
    await sweepOutcomeNotices();
    expect(sent().map(([id]) => id)).toEqual(ids.slice(0, OUTCOME_CAP));
    await sweepOutcomeNotices();
    expect(sent().map(([id]) => id)).toEqual(ids);
  });
});

describe("a confirmation email still owed when its wait has ended", () => {
  it.each([
    ["the receipt no longer waits", []],
    ["a newer wait has replaced it", [wait("r", 0, 8, 2)]],
  ])("is closed with nothing sent when %s", async (_why, waiting) => {
    store.notices = [{ id: 1, receiptId: "r", event: "confirmation_requested:1", doneAt: null }];
    store.waiting = waiting;
    expect(await sweepOutcomeNotices()).toEqual({ handedOver: 1, failed: 0 });
    expect(post).not.toHaveBeenCalled();
    expect(store.notices[0].doneAt).not.toBeNull();
  });
});
