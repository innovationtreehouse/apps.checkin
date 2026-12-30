import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RECEIPT_SETTINGS, getOrgSettings } from "../../lib/receipt-flow";

// Read methods only, so a settings read that writes throws.
const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../../db", () => ({ db: { receiptOrgSettings: { findUnique } } }));

beforeEach(() => findUnique.mockReset());

it("the default settings match the columns in schema.prisma", () => {
  const schema = readFileSync(new URL("../../../prisma/schema.prisma", import.meta.url), "utf8");
  const model = schema.match(/^model ReceiptOrgSettings \{$([\s\S]*?)^\}$/m)?.[1] ?? "";
  const columns = [...model.matchAll(/^\s+(\w+)\s+\w+.*@default\((.*?)\)/gm)].map(([, field, value]) => [field, JSON.parse(value)]);
  expect(DEFAULT_RECEIPT_SETTINGS).toEqual(Object.fromEntries(columns));
});

it("an org with no settings row reads as the defaults", async () => {
  findUnique.mockResolvedValue(null);
  expect(await getOrgSettings("org-1")).toEqual({ orgId: "org-1", ...DEFAULT_RECEIPT_SETTINGS });
});

it("an org's stored settings are returned as they are", async () => {
  const stored = { orgId: "org-1", ...DEFAULT_RECEIPT_SETTINGS, ocrEnabled: false };
  findUnique.mockResolvedValue(stored);
  expect(await getOrgSettings("org-1")).toEqual(stored);
});
