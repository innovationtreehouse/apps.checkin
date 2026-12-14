jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
import { render, screen } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import OrgItemsPage from "@checkin/local-inventory/pages/orgItems";
import { resetRtl } from "@/test-helpers/rtl";

beforeEach(() => resetRtl());

let countBody: { total: number; truncated?: boolean } = { total: 0 };

jest.mock("@checkin/local-inventory/components/api", () => ({
  ...jest.requireActual("@checkin/local-inventory/components/api"),
  useCanManage: () => false,
  useCatalogNames: () => ({ names: new Map(), missing: new Set(), failed: new Set() }),
  useLoad: (path: string | null) => ({
    data: path?.startsWith("/org-items/count") ? countBody : path?.startsWith("/org-items") ? { OrgItem: [], InventoryProvisionalItem: [] } : [],
    error: null,
    reload: jest.fn(),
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
