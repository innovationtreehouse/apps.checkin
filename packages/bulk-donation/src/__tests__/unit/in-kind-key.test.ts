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
  it("keeps the production key as the plain org id, source and gift", () => {
    expect(inKindKey("production", ORG, "receipt", 42)).toBe("in-kind:treehouse:receipt:42");
  });

  it("hashes the org id in the sandbox: stable, per org, and never the org's name", () => {
    const key = inKindKey("sandbox", ORG, "receipt", 42);
    expect(key).toMatch(/^in-kind:o[0-9a-f]{16}:receipt:42$/);
    expect(key).not.toMatch(/treehouse/i);
    expect(inKindKey("sandbox", ORG, "receipt", 42)).toBe(key);
    expect(inKindKey("sandbox", "other-org", "receipt", 42)).not.toBe(key);
  });

  it("lets a sandbox in-kind journal pass the guard, which still refuses the org's name elsewhere in the body", () => {
    const key = inKindKey("sandbox", ORG, "receipt", 42);
    expect(() => assertPayloadMarked("sandbox", "JournalEntry", journal(key))).not.toThrow();
    expect(() => assertPayloadMarked("sandbox", "JournalEntry", journal(key, "Treehouse lathe"))).toThrow(/names the org/);
    expect(() => assertPayloadMarked("sandbox", "JournalEntry", journal(inKindKey("production", ORG, "receipt", 42)))).toThrow(/names the org/);
  });
});
