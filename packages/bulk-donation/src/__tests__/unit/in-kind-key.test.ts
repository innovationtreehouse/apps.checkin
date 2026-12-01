import { describe, expect, it } from "vitest";
import { TEST_NOTE_MARKER, assertPayloadMarked } from "@checkin/quickbooks";
import { inKindKey } from "../../lib/in-kind-poster";

const ORG = "treehouse";
const journal = (key: string, description = "Paper") => ({
  TxnDate: "2026-10-20",
  Line: [
    { Amount: 33, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: "Credit", AccountRef: { value: "400" } } },
    { Amount: 33, Description: description, DetailType: "JournalEntryLineDetail", JournalEntryLineDetail: { PostingType: "Debit", AccountRef: { value: "600" } } },
  ],
  PrivateNote: `In-kind gift receipt 42\n${TEST_NOTE_MARKER} [checkin:${key}]`,
});

describe("inKindKey", () => {
  it("names only the source and gift id, never the org", () => {
    expect(inKindKey("receipt", 42)).toBe("in-kind:receipt:42");
    expect(inKindKey("receipt", 42)).not.toContain(ORG);
  });

  it("gives two gifts with the same id from different sources different keys", () => {
    expect(inKindKey("receipt", 42)).not.toBe(inKindKey("manual", 42));
  });

  it("lets a sandbox in-kind journal pass the guard, which still refuses the org's name elsewhere in the body", () => {
    const key = inKindKey("receipt", 42);
    expect(() => assertPayloadMarked("sandbox", "JournalEntry", journal(key))).not.toThrow();
    expect(() => assertPayloadMarked("sandbox", "JournalEntry", journal(key, "Treehouse lathe"))).toThrow(/names the org/);
  });
});
