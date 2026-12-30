import { fullPriceToSave, fullPriceToShow, isProgramCheckoutBroken, programCheckoutBrokenWhere } from "@/lib/programCheckout";

describe("fullPriceToSave", () => {
  it.each([
    ["members-only with a member price takes it", true, 5000, null, 5000],
    ["members-only keeps a full price that was sent", true, 5000, 8000, 8000],
    ["members-only keeps a sent full price of zero", true, 5000, 0, 0],
    ["members-only and unpriced stays unpriced", true, null, null, null],
    ["members-only at a zero member price stays unpriced", true, 0, null, null],
    ["open to everyone stays unset", false, 5000, null, null],
  ])("%s", (_label, orgMemberOnly, orgMemberPriceCents, nonOrgMemberPriceCents, expected) => {
    expect(fullPriceToSave({ orgMemberOnly, orgMemberPriceCents, nonOrgMemberPriceCents })).toBe(expected);
  });
});

describe("fullPriceToShow", () => {
  it.each([
    ["hides a members-only full price that repeats the member price", true, 5000, 5000, null],
    ["shows a members-only full price that differs", true, 5000, 8000, 8000],
    ["shows equal prices on a program open to everyone", false, 5000, 5000, 5000],
  ])("%s", (_label, orgMemberOnly, orgMemberPriceCents, nonOrgMemberPriceCents, expected) => {
    expect(fullPriceToShow({ orgMemberOnly, orgMemberPriceCents, nonOrgMemberPriceCents })).toBe(expected);
  });
});

describe("isProgramCheckoutBroken", () => {
  it("free program (no prices) is never broken", () => {
    expect(isProgramCheckoutBroken({
      orgMemberPriceCents: null, nonOrgMemberPriceCents: null, shopifyVariantId: null,
    })).toBe(false);
  });

  it("zero price is treated as free, not broken", () => {
    expect(isProgramCheckoutBroken({
      orgMemberPriceCents: 0, nonOrgMemberPriceCents: 0, shopifyVariantId: null,
    })).toBe(false);
  });

  // One variant covers both tiers — member pricing is a checkout-time discount code.
  it("both tiers priced with the variant set is not broken", () => {
    expect(isProgramCheckoutBroken({
      orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 8000, shopifyVariantId: "gid-1",
    })).toBe(false);
  });

  it("a priced program with no variant is broken", () => {
    expect(isProgramCheckoutBroken({
      orgMemberPriceCents: 5000, nonOrgMemberPriceCents: 8000, shopifyVariantId: null,
    })).toBe(true);
  });

  it("a priced org tier alone with no variant is broken", () => {
    expect(isProgramCheckoutBroken({
      orgMemberPriceCents: 5000, nonOrgMemberPriceCents: null, shopifyVariantId: null,
    })).toBe(true);
  });

  it("a priced non-org tier alone with no variant is broken", () => {
    expect(isProgramCheckoutBroken({
      orgMemberPriceCents: null, nonOrgMemberPriceCents: 8000, shopifyVariantId: null,
    })).toBe(true);
  });
});

// With the store closed the public item is a draft nobody can buy, so a family
// holding a claim pays on the reserved-seat variant.
describe("isProgramCheckoutBroken while the store is closed", () => {
  it("is not broken with a reserved-seat variant, so a claim holder can pay", () => {
    expect(isProgramCheckoutBroken({
      nonOrgMemberPriceCents: 8000, shopifyVariantId: "gid-1", claimantShopifyVariantId: "gid-2",
    }, true)).toBe(false);
  });

  it("is broken with only the public variant", () => {
    expect(isProgramCheckoutBroken({
      nonOrgMemberPriceCents: 8000, shopifyVariantId: "gid-1", claimantShopifyVariantId: null,
    }, true)).toBe(true);
  });

  it("a free program is never broken", () => {
    expect(isProgramCheckoutBroken({ nonOrgMemberPriceCents: 0, claimantShopifyVariantId: null }, true)).toBe(false);
  });
});

// ── predicate ≡ WHERE ────────────────────────────────────────────────────────
// The count query (nav todo-counts) runs programCheckoutBrokenWhere in
// Postgres; the list/detail UI runs isProgramCheckoutBroken in JS. If they
// disagree the badge count contradicts the list it links to, so assert them
// equal over the whole matrix rather than trusting the two to be edited together.

type Row = {
  orgMemberPriceCents: number | null;
  nonOrgMemberPriceCents: number | null;
  shopifyVariantId: string | null;
  claimantShopifyVariantId: string | null;
};

/**
 * Evaluate the subset of Prisma `where` grammar this fragment uses against a row,
 * with SQL null semantics: `field: null` is IS NULL, and `{ gt: n }` on a NULL
 * column is unknown → no match.
 */
function whereMatches(where: Record<string, unknown>, row: Row): boolean {
  for (const [key, clause] of Object.entries(where)) {
    if (key === "OR") {
      if (!(clause as Record<string, unknown>[]).some((c) => whereMatches(c, row))) return false;
      continue;
    }
    const value = (row as unknown as Record<string, unknown>)[key];
    if (clause === null) {
      if (value !== null && value !== undefined) return false;
    } else if (clause && typeof clause === "object" && typeof (clause as { gt?: unknown }).gt === "number") {
      const { gt } = clause as { gt: number };
      if (typeof value !== "number" || !(value > gt)) return false;
    } else {
      throw new Error(`whereMatches: unhandled shape for ${key}: ${JSON.stringify(clause)}`);
    }
  }
  return true;
}

describe("programCheckoutBrokenWhere agrees with isProgramCheckoutBroken", () => {
  const PRICES = [null, 0, 5000];
  const VARIANTS = [null, "gid-1"];

  it.each([false, true])("matches the predicate on every price × variant combination (store closed: %s)", (storeClosed) => {
    for (const orgMemberPriceCents of PRICES) {
      for (const nonOrgMemberPriceCents of PRICES) {
        for (const shopifyVariantId of VARIANTS) {
          for (const claimantShopifyVariantId of VARIANTS) {
            const row: Row = { orgMemberPriceCents, nonOrgMemberPriceCents, shopifyVariantId, claimantShopifyVariantId };
            const query = whereMatches(programCheckoutBrokenWhere(storeClosed) as Record<string, unknown>, row);
            expect({ row, broken: query }).toEqual({ row, broken: isProgramCheckoutBroken(row, storeClosed) });
          }
        }
      }
    }
  });
});
