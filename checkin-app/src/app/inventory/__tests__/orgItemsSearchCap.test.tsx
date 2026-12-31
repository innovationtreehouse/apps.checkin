jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
import { fireEvent, render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import OrgItemsPage from "@checkin/local-inventory/pages/orgItems";
import { resetRtl } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

let countBody: { total: number; truncated?: boolean } = { total: 0 };
const NO_ROWS = { OrgItem: [], InventoryProvisionalItem: [] };
let rows: { data: typeof NO_ROWS | null; error: string | null } = { data: NO_ROWS, error: null };
const reloaded: string[] = [];

jest.mock("@checkin/local-inventory/components/api", () => ({
  ...jest.requireActual("@checkin/local-inventory/components/api"),
  useCanManage: () => false,
  useCatalogNames: () => ({ names: new Map(), missing: new Set(), failed: new Set() }),
  useLoad: (path: string) => ({
    ...(path.startsWith("/org-items?") ? rows : { data: path.startsWith("/org-items/count") ? countBody : [], error: null }),
    reload: () => { reloaded.push(path); },
  }),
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

const NOTICE = "200+ matches. Refine your search to see more.";

describe("Org inventory search cap", () => {
  it("tells the reader to refine the search when the count says the matches were cut", () => {
    countBody = { total: 3, truncated: true };
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(screen.getByRole("status")).toHaveTextContent(NOTICE);
  });

  it("shows no notice when the matches were not cut", () => {
    countBody = { total: 3, truncated: false };
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});

describe("Org inventory load states", () => {
  beforeEach(() => { reloaded.length = 0; });
  afterEach(() => { rows = { data: NO_ROWS, error: null }; });

  it("says the inventory couldn't load, not that there are no items, and Retry reads it again", () => {
    rows = { data: null, error: "Server error" };
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load inventory");
    expect(screen.queryByText("No items found")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(reloaded).toEqual([expect.stringMatching(/^\/org-items\?/), expect.stringMatching(/^\/org-items\/count\?/)]);
  });

  it("says No items found only once the rows have loaded", () => {
    rows = { data: null, error: null };
    const view = render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByText("No items found")).not.toBeInTheDocument();

    rows = { data: NO_ROWS, error: null };
    view.rerender(<MantineProvider><OrgItemsPage /></MantineProvider>);
    expect(screen.getByText("No items found")).toBeInTheDocument();
  });
});
