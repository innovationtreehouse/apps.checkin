import { describe, expect, it } from "vitest";
import { mailIntakeAlertLine } from "../../mailIntakeAlerts";

const lastSeenAt = new Date("2026-11-20T09:00:00Z");
const DAY = 24 * 60 * 60_000;
const utcDay = async (at: Date) => at.toISOString().slice(0, 10);

describe("mailIntakeAlertLine", () => {
  it("dates an expired history, through the host's day, from the checkpoint's age at the run that last raised it", async () => {
    expect(await mailIntakeAlertLine("history_expired", { checkpointAgeMs: 9 * DAY }, lastSeenAt, utcDay)).toBe(
      "Receipt mail: Gmail no longer had the mailbox's change history from 2026-11-11, so the last 30 days were read again instead. Mail older than 30 days that was never taken in can't be recovered.",
    );
  });

  it("gives an exact backlog as its count", async () => {
    expect(await mailIntakeAlertLine("backlog_growing", { backlog: 120, priorBacklog: 80, backlogExact: true }, lastSeenAt, utcDay)).toBe(
      "Receipt mail: 120 emails are waiting to be taken in, up from 80 after the last run. Run a catch-up from the mail page, or check the daily run is finishing.",
    );
  });

  it("gives a count that stopped short as at least that many", async () => {
    expect(await mailIntakeAlertLine("backlog_growing", { backlog: 120, priorBacklog: 80, backlogExact: false }, lastSeenAt, utcDay)).toBe(
      "Receipt mail: at least 120 emails are waiting to be taken in, up from 80 after the last run. Run a catch-up from the mail page, or check the daily run is finishing.",
    );
  });

  it("has no line for a detail missing its kind's counts", async () => {
    expect(await mailIntakeAlertLine("history_expired", {}, lastSeenAt, utcDay)).toBeNull();
    expect(await mailIntakeAlertLine("history_expired", null, lastSeenAt, utcDay)).toBeNull();
    expect(await mailIntakeAlertLine("backlog_growing", { backlog: 120, priorBacklog: 80 }, lastSeenAt, utcDay)).toBeNull();
    expect(await mailIntakeAlertLine("backlog_growing", { backlog: "120", priorBacklog: 80, backlogExact: true }, lastSeenAt, utcDay)).toBeNull();
  });
});
