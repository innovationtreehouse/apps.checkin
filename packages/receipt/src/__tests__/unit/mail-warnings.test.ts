import { describe, expect, it } from "vitest";
import { HELD_MAIL_DISCARD_AFTER_MS, MAIL_WARNING_MS, heldMailDiscardLine, heldMailDueForDiscard, unprocessedMailExpiryLine } from "../../lib/mailWarnings";

const NOW = new Date("2034-01-01T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const WARN_FROM = HELD_MAIL_DISCARD_AFTER_MS - MAIL_WARNING_MS;
const heldAgo = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

describe("heldMailDueForDiscard", () => {
  it("lists held items inside the warning window, oldest hold first, each with its discard date", () => {
    const items = [
      { id: 1, status: "held", heldAt: heldAgo(WARN_FROM + DAY) },
      { id: 2, status: "held", heldAt: heldAgo(WARN_FROM + 9 * DAY) },
      { id: 3, status: "held", heldAt: heldAgo(HELD_MAIL_DISCARD_AFTER_MS + DAY) },
    ];
    const due = heldMailDueForDiscard(items, NOW);
    expect(due.map((i) => i.id)).toEqual([3, 2, 1]);
    expect(due[2].discardAt).toEqual(new Date(NOW.getTime() + 9 * DAY));
  });

  it("leaves out held items outside the window, and items that are not held", () => {
    const items = [
      { id: 1, status: "held", heldAt: heldAgo(WARN_FROM - DAY) },
      { id: 2, status: "deferred", heldAt: null },
      { id: 3, status: "assigned", heldAt: heldAgo(WARN_FROM + DAY) },
    ];
    expect(heldMailDueForDiscard(items, NOW)).toEqual([]);
  });
});

describe("heldMailDiscardLine", () => {
  it("names the count and the 10-day window", () => {
    expect(heldMailDiscardLine(1)).toBe("1 held item will be discarded in the next 10 days");
    expect(heldMailDiscardLine(4)).toBe("4 held items will be discarded in the next 10 days");
  });
});

describe("unprocessedMailExpiryLine", () => {
  it("names the count and the 10-day window", () => {
    expect(unprocessedMailExpiryLine(1)).toBe("1 mailed message will expire unprocessed in the next 10 days");
    expect(unprocessedMailExpiryLine(2)).toBe("2 mailed messages will expire unprocessed in the next 10 days");
  });
});
