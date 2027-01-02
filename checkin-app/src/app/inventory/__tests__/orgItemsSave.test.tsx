jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
import { HttpError } from "@checkin/component-ui";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import OrgItemsPage, { UnlocatedItemsPage } from "@checkin/local-inventory/pages/orgItems";
import { resetRtl } from "@/test-helpers/rtl";

jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));

const mockApi = jest.fn();
const loaded: string[] = [];
const reloaded: string[] = [];

beforeEach(() => {
  resetRtl();
  mockApi.mockReset();
  jest.mocked(notifications.show).mockClear();
  loaded.length = 0;
  reloaded.length = 0;
});

const LOADED = {
  id: 1, gtin13: "0000000000017", existingQuantity: 2, desiredQuantity: 4,
  locationId: 7, backstockLocationId: null, location: { id: 7, name: "Bin" }, backstockLocation: null,
};

jest.mock("@checkin/local-inventory/components/api", () => ({
  ...jest.requireActual("@checkin/local-inventory/components/api"),
  api: (...args: unknown[]) => mockApi(...args),
  useCanManage: () => true,
  useCatalogNames: () => ({ names: new Map(), missing: new Set(), failed: new Set() }),
  useLoad: (path: string) => {
    loaded.push(path);
    return {
      data: path.startsWith("/org-items/count") ? { total: 1 } : path === "/locations" ? [{ id: 7, name: "Bin" }] : { OrgItem: [LOADED], InventoryProvisionalItem: [] },
      error: null,
      reload: () => { reloaded.push(path); },
    };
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

function openEdit() {
  render(<MantineProvider><OrgItemsPage /></MantineProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
}
const desired = async () => screen.findByLabelText("Desired quantity");
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save" }));
const putBody = () => {
  const put = mockApi.mock.calls.find(([, init]) => init?.method === "PUT");
  return JSON.parse(put?.[1].body);
};

const toast = (color: string, message: string) => expect.objectContaining({ color, message });
const expectListAndCountReloaded = () =>
  expect(reloaded).toEqual(expect.arrayContaining([expect.stringMatching(/^\/org-items\?/), expect.stringMatching(/^\/org-items\/count\?/)]));

describe("Org item edit form", () => {
  it("sends only the changed field, with the value it was loaded with", async () => {
    mockApi.mockResolvedValue(LOADED);
    openEdit();
    fireEvent.change(await desired(), { target: { value: "9" } });
    save();

    await waitFor(() => expect(putBody()).toEqual({ desiredQuantity: 9, expectedDesiredQuantity: 4 }));
  });

  it("after a refused save shows the other manager's value and checks against it", async () => {
    mockApi.mockRejectedValueOnce(new HttpError("This item changed since you loaded it", 409));
    mockApi.mockResolvedValue({ OrgItem: { ...LOADED, desiredQuantity: 6 } });
    openEdit();
    fireEvent.change(await desired(), { target: { value: "9" } });
    save();
    await waitFor(async () => expect(await desired()).toHaveValue("6"));

    mockApi.mockClear();
    fireEvent.change(await desired(), { target: { value: "8" } });
    save();

    await waitFor(() => expect(putBody()).toEqual({ desiredQuantity: 8, expectedDesiredQuantity: 6 }));
  });

  it("says the item was updated, closes the form and reads the list again", async () => {
    mockApi.mockResolvedValue(LOADED);
    openEdit();
    fireEvent.change(await desired(), { target: { value: "9" } });
    save();

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(notifications.show).toHaveBeenCalledWith(toast("green", "Item updated"));
    expectListAndCountReloaded();
  });

  it("keeps what the manager typed when a refused save's re-read fails too", async () => {
    mockApi.mockRejectedValueOnce(new HttpError("This item changed since you loaded it", 409));
    mockApi.mockRejectedValueOnce(new HttpError("Server error", 500));
    openEdit();
    fireEvent.change(await desired(), { target: { value: "9" } });
    save();

    await waitFor(() => expect(mockApi).toHaveBeenLastCalledWith("/org-items/0000000000017"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(await desired()).toHaveValue("9");
    expect(notifications.show).toHaveBeenCalledWith(toast("red", "This item changed since you loaded it"));
  });
});

describe("Adding an org item", () => {
  const PART = { gtin13: "4006381333931", name: "Cordless Drill", category: { name: "Tools" }, subcategory: { name: "Power" } };

  beforeEach(() => {
    jest.spyOn(global, "fetch").mockImplementation(async () => new Response(JSON.stringify([PART]), { status: 200 }));
  });
  afterEach(() => jest.restoreAllMocks());

  it("waits for a part to be picked, then adds it with its quantity and location", async () => {
    mockApi.mockResolvedValue({});
    render(<MantineProvider><OrgItemsPage /></MantineProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Add item" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();

    const part = dialog.getByRole("textbox", { name: "Part" });
    fireEvent.click(part);
    fireEvent.change(part, { target: { value: "drill" } });
    fireEvent.click(await screen.findByRole("option", { name: /Cordless Drill/ }));
    fireEvent.change(dialog.getByLabelText("Have (existing quantity)"), { target: { value: "5" } });
    fireEvent.click(dialog.getByRole("textbox", { name: "Location" }));
    fireEvent.click(await screen.findByRole("option", { name: "Bin" }));
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const [path, init] = mockApi.mock.calls[0];
    expect([path, init.method]).toEqual(["/org-items", "POST"]);
    expect(JSON.parse(init.body)).toEqual({ gtin13: PART.gtin13, existingQuantity: 5, desiredQuantity: 0, locationId: 7, backstockLocationId: null });
    expect(notifications.show).toHaveBeenCalledWith(toast("green", "Item added"));
    expectListAndCountReloaded();
  });
});

describe("Removing an org item", () => {
  async function confirmRemoval() {
    // env="test" renders dialogs inline, not through a portal, and turns the fade off, so a closed one leaves the page at once.
    render(<MantineProvider env="test"><OrgItemsPage /></MantineProvider>);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Remove 0000000000017 from organization inventory? Its quantities and locations are lost.");
    expect(mockApi).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
  }

  it("removes the item only once confirmed, then reads the list again", async () => {
    mockApi.mockResolvedValue({});
    await confirmRemoval();

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockApi.mock.calls).toEqual([["/org-items/0000000000017", { method: "DELETE" }]]);
    expect(notifications.show).toHaveBeenCalledWith(toast("green", "Item removed from organization inventory"));
    expectListAndCountReloaded();
  });

  it("shows why a removal was refused and keeps the confirmation open", async () => {
    mockApi.mockRejectedValue(new HttpError("Organization item not found", 404));
    await confirmRemoval();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(toast("red", "Organization item not found")));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(reloaded).toEqual([]);
  });
});

describe("Items that need a location", () => {
  it("lists and counts only unlocated items, and offers Edit but no Add item", () => {
    render(<MantineProvider><UnlocatedItemsPage /></MantineProvider>);
    const unlocated = (prefix: string) =>
      loaded.filter((path) => path.startsWith(prefix)).map((path) => new URLSearchParams(path.split("?")[1]).get("unlocated"));
    expect(new Set(unlocated("/org-items?"))).toEqual(new Set(["true"]));
    expect(new Set(unlocated("/org-items/count?"))).toEqual(new Set(["true"]));
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add item" })).not.toBeInTheDocument();
  });
});
