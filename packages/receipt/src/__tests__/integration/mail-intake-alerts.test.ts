/** The mail intake alerts on the Problems list: listed from undismissed rows, dismissed by stamping `dismissedAt`. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "../../db";
import { dismissStuckItem, stuckItems } from "../../stuckItems";
import { describeDb } from "../helpers/db";
import { TEST_ORG_ID, clearAll, configure } from "../helpers/setup";

const DAY = 24 * 60 * 60_000;
const raisedAt = new Date("2026-11-18T09:00:00Z");
const lastSeenAt = new Date("2026-11-20T09:00:00Z");

const EXPIRED_LINE =
  "Receipt mail: Gmail no longer had the mailbox's change history from Nov 11, 2026, so the last 30 days were read again instead. Mail older than 30 days that was never taken in can't be recovered.";
const BACKLOG_LINE =
  "Receipt mail: at least 120 emails are waiting to be taken in, up from 80 after the last run. Run a catch-up from the mail page, or check the daily run is finishing.";

function raise(kind: string, detail: object, opts: { orgId?: string; dismissedAt?: Date } = {}) {
  return db.receiptMailIntakeAlert.create({
    data: { orgId: opts.orgId ?? TEST_ORG_ID, kind, raisedAt, lastSeenAt, detail, dismissedAt: opts.dismissedAt ?? null },
  });
}

beforeEach(async () => {
  await clearAll();
  configure();
});
afterEach(() => vi.restoreAllMocks());

describeDb("mail intake alerts on the Problems list", () => {
  it("lists nothing while no alert is raised", async () => {
    expect(await stuckItems()).toEqual([]);
  });

  it("lists each raised kind as a dismiss-only item with its line, timed from when it was raised", async () => {
    const expired = await raise("history_expired", { checkpointAgeMs: 9 * DAY });
    const backlog = await raise("backlog_growing", { backlog: 120, priorBacklog: 80, backlogExact: false });

    expect(await stuckItems()).toEqual([
      { id: String(expired.id), step: "mail history expired", href: "/receipts/mail", failedAt: raisedAt, alert: true, detail: EXPIRED_LINE },
      { id: String(backlog.id), step: "mail backlog growing", href: "/receipts/mail", failedAt: raisedAt, alert: true, detail: BACKLOG_LINE },
    ]);
  });

  it("dates an expired history through the host's org day", async () => {
    const days: Date[] = [];
    configure({ orgDates: { day: async (at) => (days.push(at), "Nov 10, 2026"), today: async () => "2026-11-10", timeZone: async () => "UTC" } });
    await raise("history_expired", { checkpointAgeMs: 9 * DAY });

    const [item] = await stuckItems();

    expect(days).toEqual([new Date(lastSeenAt.getTime() - 9 * DAY)]);
    expect(item).toMatchObject({ detail: expect.stringContaining("change history from Nov 10, 2026, so") });
  });

  it("leaves out a dismissed alert and another org's", async () => {
    await raise("backlog_growing", { backlog: 120, priorBacklog: 80, backlogExact: true }, { dismissedAt: lastSeenAt });
    await raise("history_expired", { checkpointAgeMs: DAY }, { orgId: "00000000-0000-0000-0000-000000000099" });

    expect(await stuckItems()).toEqual([]);
  });

  it("still lists an alert whose detail lacks its counts, with no line", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const row = await raise("backlog_growing", {});

    expect(await stuckItems()).toEqual([{ id: String(row.id), step: "mail backlog growing", href: "/receipts/mail", failedAt: raisedAt, alert: true }]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining(String(row.id)));
  });

  it("a dismissal stamps dismissedAt, and the alert leaves the list for good", async () => {
    const row = await raise("history_expired", { checkpointAgeMs: 9 * DAY });

    await dismissStuckItem({ id: String(row.id), step: "mail history expired" });

    const after = await db.receiptMailIntakeAlert.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.dismissedAt).toBeInstanceOf(Date);
    expect(await stuckItems()).toEqual([]);
    await expect(dismissStuckItem({ id: String(row.id), step: "mail history expired" })).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a dismissal under the other kind's step or for another org's alert", async () => {
    const row = await raise("history_expired", { checkpointAgeMs: DAY });
    const other = await raise("history_expired", { checkpointAgeMs: DAY }, { orgId: "00000000-0000-0000-0000-000000000099" });

    await expect(dismissStuckItem({ id: String(row.id), step: "mail backlog growing" })).rejects.toMatchObject({ status: 404 });
    await expect(dismissStuckItem({ id: String(other.id), step: "mail history expired" })).rejects.toMatchObject({ status: 404 });
    expect(await db.receiptMailIntakeAlert.count({ where: { dismissedAt: { not: null } } })).toBe(0);
  });

  it("keeps no record of a dismissal for any other step", async () => {
    const row = await raise("backlog_growing", { backlog: 3, priorBacklog: 2, backlogExact: true });

    await dismissStuckItem({ id: String(row.id), step: "flow" });

    expect(await stuckItems()).toHaveLength(1);
  });
});
