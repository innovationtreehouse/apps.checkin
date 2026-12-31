import { describe, expect, it } from "vitest";
import { strayNote } from "../../lib/rules/strayNote";

type Row = Parameters<typeof strayNote>[0];
const row = (over: Partial<Row> = {}): Row => ({ depositId: null, qbNote: null, resolution: null, ...over });

const OPEN = "app entry 10 is not linked; void or link it";
const DISMISSED = "app entry 10 is not linked and was found after this payout was skipped; void it in QuickBooks, or clear this note to leave it there";

describe("strayNote", () => {
  it.each<[string, Row, boolean, string | null]>([
    ["that holds this deposit", row({ depositId: "10" }), false, null],
    ["claimed by a post", row(), true, null],
    ["whose note names this entry", row({ qbNote: OPEN }), false, null],
    ["whose note names this entry after another note", row({ qbNote: `app entry 9 is not linked; void or link it; ${OPEN}` }), false, null],
    ["dismissed, whose note names this entry", row({ resolution: "DISMISSED", qbNote: DISMISSED }), false, null],
    ["whose note names a different entry", row({ qbNote: "app entry 9 is not linked; void or link it" }), false, OPEN],
    ["that holds another deposit", row({ depositId: "9" }), false, OPEN],
    ["dismissed", row({ resolution: "DISMISSED" }), false, DISMISSED],
    ["matched by hand", row({ resolution: "MANUAL" }), false, OPEN],
    ["still open", row(), false, OPEN],
  ])("a payout %s", (_, current, claimed, note) => {
    expect(strayNote(current, "10", claimed)).toBe(note);
  });
});
