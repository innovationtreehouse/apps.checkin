jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import AccountMappingPage, { nameOptions } from "@checkin/expense/pages/accountMapping";
import { paged } from "@checkin/component-ui";
import { resetRtl } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

let mockLoads: Record<string, unknown> = {};
let mockErrors: Record<string, string> = {};
let mockIsFinance = true;
const mockSend = jest.fn();

jest.mock("@checkin/expense/components/api", () => ({
  useLoad: (path: string | null) => ({
    data: path ? mockLoads[path] ?? null : null,
    error: path ? mockErrors[path] ?? null : null,
    reload: () => {},
  }),
  useRoles: () => ({ isFinance: mockIsFinance, isBoard: !mockIsFinance }),
  paged: jest.requireActual("@checkin/component-ui").paged,
  send: (...args: unknown[]) => mockSend(...args),
}));
jest.mock("@checkin/component-ui", () => ({ ...jest.requireActual("@checkin/component-ui"), CatalogPicker: () => null }));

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

beforeEach(() => {
  mockSend.mockClear();
  mockErrors = {};
  mockLoads = {
    [paged("/account-mapping", 1)]: [],
    "/qb-accounts": [
      { id: 1, name: "Supplies", qbAccount: "4000" },
      { id: 2, name: "Equipment", qbAccount: "1500" },
    ],
    "/api/books-map/quickbooks-accounts": [
      { id: "4000", name: "Supplies", accountType: "Expense", active: true },
      { id: "1500", name: "Equipment", accountType: "Fixed Asset", active: true },
    ],
    "/api/catalog/categories": [
      { id: 1, name: "Electronics", letter: "E" },
      { id: 2, name: "Wood", letter: "W" },
    ],
    "/api/catalog/subcategories": [
      { id: 10, name: "Resistors", number: 1, categoryId: 1 },
      { id: 11, name: "Capacitors", number: 2, categoryId: 1 },
      { id: 20, name: "Plywood", number: 1, categoryId: 2 },
    ],
  };
  render(<MantineProvider><AccountMappingPage /></MantineProvider>);
});

const offeredBy = (name: string) => {
  fireEvent.click(screen.getByRole("textbox", { name }));
  return screen.getAllByRole("option").map((o) => o.textContent);
};
const offered = () => offeredBy("QuickBooks account");
const pick = (name: string, option: string) => {
  fireEvent.click(screen.getByRole("textbox", { name }));
  fireEvent.click(screen.getByRole("option", { name: option }));
};

describe("Account mapping rule picker", () => {
  it("offers a rule that doesn't say it's capital only expense accounts", () => {
    expect(offered()).toEqual(["Supplies"]);
  });

  it("offers a capital rule only Fixed Asset accounts", () => {
    fireEvent.click(screen.getByRole("textbox", { name: "Capital" }));
    fireEvent.click(screen.getByRole("option", { name: "Yes" }));
    expect(offered()).toEqual(["Equipment"]);
  });
});

describe("Account mapping category and subcategory pickers", () => {
  it("offers Any plus the catalog categories", () => {
    expect(offeredBy("Category")).toEqual(["Any", "Electronics", "Wood"]);
  });

  it("leaves the subcategory at Any while the category is Any", () => {
    expect(screen.getByRole("textbox", { name: "Subcategory" })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: "Subcategory" })).toHaveValue("Any");
  });

  it("offers only the chosen category's subcategories", () => {
    pick("Category", "Electronics");
    expect(offeredBy("Subcategory")).toEqual(["Any", "Resistors", "Capacitors"]);
  });

  it("resets the subcategory to Any when the category changes", () => {
    pick("Category", "Electronics");
    pick("Subcategory", "Resistors");
    pick("Category", "Wood");
    expect(screen.getByRole("textbox", { name: "Subcategory" })).toHaveValue("Any");
    pick("Subcategory", "Plywood");
    pick("Category", "Any");
    expect(screen.getByRole("textbox", { name: "Subcategory" })).toHaveValue("Any");
    expect(screen.getByRole("textbox", { name: "Subcategory" })).toBeDisabled();
  });

  it("saves Any as *", () => {
    pick("QuickBooks account", "Supplies");
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(mockSend).toHaveBeenCalledWith(
      "/account-mapping",
      "POST",
      expect.objectContaining({ category: "*", subcategory: "*" }),
      "Rule added",
    );
  });

  it("saves the chosen names", () => {
    pick("Category", "Wood");
    pick("Subcategory", "Plywood");
    pick("QuickBooks account", "Supplies");
    fireEvent.click(screen.getByRole("button", { name: "Add rule" }));
    expect(mockSend).toHaveBeenCalledWith(
      "/account-mapping",
      "POST",
      expect.objectContaining({ category: "Wood", subcategory: "Plywood" }),
      "Rule added",
    );
  });
});

describe("Account mapping rule delete", () => {
  it("asks first, naming the rule and its account, and deletes only once confirmed", async () => {
    cleanup();
    mockLoads[paged("/account-mapping", 1)] = [{ id: 5, category: "Wood", subcategory: "Plywood", partNumber: "*", isDelayed: null, isCapital: false, qbAccount: "4000" }];
    render(<MantineProvider><AccountMappingPage /></MantineProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Delete rule" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete this rule?" });
    expect(dialog).toHaveTextContent("category Wood, subcategory Plywood, part *, delayed Any, capital No, which books to account Supplies.");
    expect(mockSend).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Delete rule" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledWith("/account-mapping/5", "DELETE", {}, "Rule deleted"));
  });
});

describe("nameOptions", () => {
  it("keeps a stored value the catalog no longer lists", () => {
    expect(nameOptions(["Wood"], "Metal").map((o) => o.value)).toEqual(["*", "Metal", "Wood"]);
  });

  it("does not repeat a value the catalog lists", () => {
    expect(nameOptions(["Wood", "Wood"], "Wood").map((o) => o.value)).toEqual(["*", "Wood"]);
  });
});

describe("Account mapping catalog load failure", () => {
  it("shows each failed catalog load on its select", () => {
    cleanup();
    mockErrors = { "/api/catalog/categories": "HTTP 500", "/api/catalog/subcategories": "HTTP 503" };
    render(<MantineProvider><AccountMappingPage /></MantineProvider>);
    expect(screen.getByText("Couldn't load categories: HTTP 500")).toBeInTheDocument();
    expect(screen.getByText("Couldn't load subcategories: HTTP 503")).toBeInTheDocument();
  });
});

describe("Account mapping inactive QuickBooks accounts", () => {
  afterEach(() => {
    mockIsFinance = true;
  });

  function renderInactiveRule() {
    cleanup();
    mockLoads = {
      ...mockLoads,
      [paged("/account-mapping", 1)]: [{ id: 5, category: "*", subcategory: "*", partNumber: "*", isDelayed: null, isCapital: null, qbAccount: "4100" }],
      "/qb-accounts": [...(mockLoads["/qb-accounts"] as unknown[]), { id: 3, name: "Old supplies", qbAccount: "4100" }],
      "/api/books-map/quickbooks-accounts": [
        ...(mockLoads["/api/books-map/quickbooks-accounts"] as unknown[]),
        { id: "4100", name: "Old supplies", accountType: "Expense", active: false },
      ],
    };
    render(<MantineProvider><AccountMappingPage /></MantineProvider>);
  }

  it("offers no inactive account, and warns beside a rule that books to one", () => {
    renderInactiveRule();
    const warning = screen.getByText("Old supplies is inactive in QuickBooks. Delete this rule and add one with an active account.").closest<HTMLElement>("[role=alert]")!;
    expect(within(warning).getByRole("button", { name: "Update now" })).toBeInTheDocument();
    expect(offered()).toEqual(["Supplies"]);
  });

  it("tells Board, who cannot delete a rule, that Finance fixes it", () => {
    mockIsFinance = false;
    renderInactiveRule();
    expect(screen.getByText("Old supplies is inactive in QuickBooks. Finance can fix this.")).toBeInTheDocument();
  });
});
