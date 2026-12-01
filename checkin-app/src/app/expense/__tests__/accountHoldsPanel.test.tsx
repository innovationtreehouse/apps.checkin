import { fireEvent, render, screen, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { buildGtin13 } from "@checkin/gtin";
import ExpenseDetailPage from "@checkin/expense/pages/expenseDetail";

let mockLoads: Record<string, unknown> = {};

jest.mock("@checkin/expense/components/api", () => ({
  useLoad: (path: string | null) => ({ data: path ? mockLoads[path] ?? null : null, error: null, reload: () => {} }),
  useRoles: () => ({ isFinance: true, isBoard: false }),
  paged: (path: string, page: number) => `${path}?page=${page}`,
  PAGE_SIZE: 50,
  send: jest.fn(),
}));

beforeAll(() => {
  window.matchMedia =
    window.matchMedia ||
    ((query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

interface LineOpts { id: number; description: string; manualQbAccount?: string | null; nonInventory?: boolean; isCapital?: boolean }
interface HoldOpts { lineItemId: number; reason: string; matchedRows?: unknown[]; status?: string }

function renderWith(lines: LineOpts[], holds: HoldOpts[], inactive: string[] = []) {
  mockLoads = {
    "/expenses/e1": {
      id: "e1", vendorName: "Acme", receiptDate: null, receiptTotalCents: 1000, taxCents: 0, shippingCents: 0, discountCents: 0,
      currency: "USD", submittedAt: "2026-10-01T00:00:00Z", state: "qb_on_hold", needsReimbursement: false, backfill: false,
      lineItems: lines.map((l, i) => ({
        lineNumber: i + 1, partNumber: null, manufacturer: null, quantity: 1, unitPriceCents: 500, totalPriceCents: 500,
        gtin13: null, isDelayed: false, isCapital: false, depreciationYears: null, capitalBudgetOwnerId: null, manualQbAccount: null, ...l,
      })),
      approvals: [],
      holds: holds.map((h, i) => ({ id: 100 + i, status: "PENDING", ...h, matchedRows: JSON.stringify(h.matchedRows ?? []) })),
    },
    "/expenses/e1/line-item-approvals": [],
    "/expenses/e1/signoffs": [],
    "/qb-accounts": [
      { id: 1, name: "Supplies", qbAccount: "4000" },
      { id: 2, name: "Tools", qbAccount: "4100" },
      { id: 3, name: "Equipment", qbAccount: "1500" },
    ],
    "/api/books-map/quickbooks-accounts": [
      { id: "4000", name: "Supplies", accountType: "Expense", active: true },
      { id: "4100", name: "Tools", accountType: "Cost of Goods Sold", active: true },
      { id: "1500", name: "Equipment", accountType: "Fixed Asset", active: true },
    ].map((a) => ({ ...a, active: !inactive.includes(a.id) })),
  };
  render(<MantineProvider><ExpenseDetailPage id="e1" /></MantineProvider>);
}

const resubmit = () => screen.getByRole("button", { name: "Resubmit" });

describe("Account holds panel", () => {
  it("words each hold reason", () => {
    renderWith(
      [
        { id: 1, description: "Cable" },
        { id: 2, description: "Bolt" },
        { id: 3, description: "Tape" },
        { id: 4, description: "Pizza", nonInventory: true },
      ],
      [
        { lineItemId: 1, reason: "NO_MATCH" },
        { lineItemId: 2, reason: "MULTIPLE_MATCHES" },
        { lineItemId: 3, reason: "NO_PART_NUMBER" },
        { lineItemId: 4, reason: "NON_INVENTORY" },
      ],
    );
    expect(screen.getByText("No account rule matches")).toBeInTheDocument();
    expect(screen.getByText("Several account rules match")).toBeInTheDocument();
    expect(screen.getByText("No Part ID; pick an account")).toBeInTheDocument();
    expect(screen.getByText("Not stock; pick an account")).toBeInTheDocument();
    expect(screen.queryByText("NO_MATCH")).not.toBeInTheDocument();
  });

  it("shows what a no-match line was looked up by", () => {
    renderWith(
      [{ id: 1, description: "Cable" }],
      [{ lineItemId: 1, reason: "NO_MATCH", matchedRows: [{ _lookupContext: { category: "Hardware", subcategory: "Cables", partNumber: "0000000000017", isDelayed: false, isCapital: false } }] }],
    );
    expect(screen.getByText("Looked up by category Hardware, subcategory Cables, Part ID 0000000000017")).toBeInTheDocument();
  });

  it("shows a minted GTIN as its Part ID short form", () => {
    const minted = buildGtin13("B", 2, 11);
    renderWith(
      [{ id: 1, description: "Cable" }, { id: 2, description: "Bolt" }],
      [
        { lineItemId: 1, reason: "NO_MATCH", matchedRows: [{ _lookupContext: { category: "Hardware", subcategory: "Cables", partNumber: minted, isDelayed: false, isCapital: false } }] },
        {
          lineItemId: 2, reason: "MULTIPLE_MATCHES",
          matchedRows: [
            { id: 7, orgId: "o", category: "*", subcategory: "*", partNumber: minted, isDelayed: null, isCapital: null, qbAccount: "4000" },
            { id: 8, orgId: "o", category: "*", subcategory: "*", partNumber: "*", isDelayed: null, isCapital: null, qbAccount: "4100" },
          ],
        },
      ],
    );
    expect(screen.getByText("Looked up by category Hardware, subcategory Cables, Part ID 02B0011")).toBeInTheDocument();
    expect(screen.getByText("Rule * / * / 02B0011 → Supplies (4000)")).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(minted))).not.toBeInTheDocument();
  });

  it("lists a several-match line's rules with their account names, not JSON", () => {
    renderWith(
      [{ id: 1, description: "Cable" }],
      [{
        lineItemId: 1, reason: "MULTIPLE_MATCHES",
        matchedRows: [
          { id: 7, orgId: "o", category: "*", subcategory: "*", partNumber: "*", isDelayed: null, isCapital: null, qbAccount: "4000" },
          { id: 8, orgId: "o", category: "Hardware", subcategory: "*", partNumber: "*", isDelayed: null, isCapital: null, qbAccount: "4100" },
        ],
      }],
    );
    expect(screen.getByText("Rule * / * / * → Supplies (4000)")).toBeInTheDocument();
    expect(screen.getByText("Rule Hardware / * / * → Tools (4100)")).toBeInTheDocument();
    expect(screen.queryByText(/qbAccount/)).not.toBeInTheDocument();
  });

  it("enables Resubmit while a held line has no account, saying how many and what Resubmit does to them", () => {
    renderWith(
      [{ id: 1, description: "Cable", manualQbAccount: "4000" }, { id: 2, description: "Tape" }],
      [{ lineItemId: 1, reason: "NO_MATCH" }, { lineItemId: 2, reason: "NO_PART_NUMBER" }],
    );
    expect(resubmit()).toBeEnabled();
    expect(screen.getByText("1 held line has no account yet. Resubmit re-reads the catalog, checks the account rules again, and holds it if it still matches none.")).toBeInTheDocument();
  });

  it("counts several held lines with no account", () => {
    renderWith(
      [{ id: 1, description: "Cable" }, { id: 2, description: "Tape" }],
      [{ lineItemId: 1, reason: "NO_MATCH" }, { lineItemId: 2, reason: "NO_PART_NUMBER" }],
    );
    expect(screen.getByText("2 held lines have no account yet. Resubmit re-reads the catalog, checks the account rules again, and holds each one that still matches none.")).toBeInTheDocument();
  });

  it("says nothing about missing accounts once every held line has one", () => {
    renderWith(
      [{ id: 1, description: "Cable", manualQbAccount: "4000" }, { id: 2, description: "Tape", manualQbAccount: "4100" }],
      [{ lineItemId: 1, reason: "NO_MATCH" }, { lineItemId: 2, reason: "NO_PART_NUMBER" }],
    );
    expect(resubmit()).toBeEnabled();
    expect(screen.queryByText(/no account yet/)).not.toBeInTheDocument();
  });

  it.each([
    [false, ["Supplies (4000)", "Tools (4100)"]],
    [true, ["Equipment (1500)"]],
  ])("offers a held line with isCapital %s only the account types it books to", (isCapital, offered) => {
    renderWith([{ id: 1, description: "Lathe", isCapital }], [{ lineItemId: 1, reason: "NO_MATCH" }]);
    fireEvent.click(screen.getByRole("textbox", { name: "QuickBooks account" }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(offered);
  });

  it("hides the panel when no hold is pending", () => {
    renderWith([{ id: 1, description: "Cable" }], [{ lineItemId: 1, reason: "NO_MATCH", status: "RESOLVED" }]);
    expect(screen.queryByText("Account holds")).not.toBeInTheDocument();
  });

  it("offers no inactive account, and warns beside a held line set to one", () => {
    renderWith([{ id: 1, description: "Cable", manualQbAccount: "4100" }], [{ lineItemId: 1, reason: "NO_MATCH" }], ["4100"]);
    const warning = screen.getByText("Tools is inactive in QuickBooks. Pick an active one.").closest<HTMLElement>("[role=alert]")!;
    expect(within(warning).getByRole("button", { name: "Update now" })).toBeInTheDocument();
    const picker = screen.getByRole("textbox", { name: "QuickBooks account" });
    expect(picker).toHaveValue("");
    fireEvent.click(picker);
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Supplies (4000)"]);
  });
});
