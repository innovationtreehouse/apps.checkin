jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import OrgItemsPage from "@checkin/local-inventory/pages/orgItems";
import { pressFromKeyboard, resetRtl, setSearchParams } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

const loaded: string[] = [];
let total = 0;

jest.mock("@checkin/local-inventory/components/api", () => ({
  ...jest.requireActual("@checkin/local-inventory/components/api"),
  useCanManage: () => false,
  useCatalogNames: () => ({ names: new Map(), missing: new Set(), failed: new Set() }),
  useLoad: (path: string | null) => {
    if (path) loaded.push(path);
    return { data: path?.startsWith("/org-items/count") ? { total } : path?.startsWith("/org-items") ? { OrgItem: [], InventoryProvisionalItem: [] } : [], error: null, reload: jest.fn() };
  },
}));

beforeAll(() => {
  window.matchMedia ||= ((query: string) =>
    ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

/** The query of the last request to `path`. */
function lastQuery(path: string) {
  const request = loaded.filter((p) => p.startsWith(`${path}?`)).at(-1) ?? "";
  return new URLSearchParams(request.split("?")[1]);
}

/** The sortBy/sortDir of the last org-items list request. */
function lastOrder() {
  const sp = lastQuery("/org-items");
  return [sp.get("sortBy"), sp.get("sortDir"), sp.get("page")];
}

const header = (name: string) => screen.getByRole("columnheader", { name });

describe("Org inventory table sort", () => {
  beforeEach(() => { loaded.length = 0; });

  it("lists by Part ID ascending until a header is clicked", () => {
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(lastOrder()).toEqual(["gtin13", "asc", "1"]);
    expect(header("Part ID")).toHaveAttribute("aria-sort", "ascending");
  });

  it("sorts by a clicked column, and reverses on a second click", () => {
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    pressFromKeyboard(within(header("Location")).getByRole("button"));
    expect(lastOrder()).toEqual(["location", "asc", "1"]);
    expect(header("Location")).toHaveAttribute("aria-sort", "ascending");
    expect(header("Part ID")).toHaveAttribute("aria-sort", "none");

    pressFromKeyboard(within(header("Location")).getByRole("button"));
    expect(lastOrder()).toEqual(["location", "desc", "1"]);
    expect(header("Location")).toHaveAttribute("aria-sort", "descending");

    pressFromKeyboard(within(header("Backstock")).getByRole("button"));
    expect(lastOrder()).toEqual(["backstock", "asc", "1"]);
  });

  it("leaves Name, Have and Desired unsortable", () => {
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    for (const name of ["Name", "Have", "Desired"]) expect(header(name)).not.toHaveAttribute("aria-sort");
  });
});

describe("Org inventory search", () => {
  beforeEach(() => {
    loaded.length = 0;
    total = 120;
  });
  afterEach(() => { total = 0; });

  it("searches the list and its count for the typed text, from the first page", async () => {
    setSearchParams("page=3");
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(lastQuery("/org-items").get("page")).toBe("3");

    fireEvent.change(screen.getByPlaceholderText("Search by name, Part ID or location…"), { target: { value: " drill " } });

    await waitFor(() => expect(lastQuery("/org-items").get("q")).toBe("drill"));
    expect(lastQuery("/org-items").get("page")).toBe("1");
    expect(lastQuery("/org-items/count").get("q")).toBe("drill");
  });
});
