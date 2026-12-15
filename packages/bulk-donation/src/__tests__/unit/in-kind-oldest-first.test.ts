import { describe, it, expect } from "vitest";
import { oldestFirst } from "../../lib/in-kind-poster";
import type { GiftToBook } from "../../services/inKindAcceptService";

const gift = (id: number, txnDate: string | null, acceptedMs: number): GiftToBook => ({
  source: "receipt", id, entityType: "in_kind", entityId: String(id), txnDate, createdAt: new Date(acceptedMs), totalCents: 100, budgetOwnerId: 1, lines: [],
});

describe("oldestFirst", () => {
  it("orders by gift date, then by acceptance, with an undated gift last", () => {
    const gifts = [gift(1, null, 1), gift(2, "2026-10-25", 2), gift(3, "2026-10-01", 9), gift(4, "2026-10-01", 3)];
    expect(oldestFirst(gifts).map((g) => g.id)).toEqual([4, 3, 2, 1]);
    expect(gifts.map((g) => g.id)).toEqual([1, 2, 3, 4]);
  });
});
