jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock({ followUrl: true }));
import { HttpError } from "@checkin/component-ui";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import ManualInKindPage from "@checkin/bulk-donation/pages/manualInKind";
import { TimezoneProvider } from "@/components/TimezoneProvider";
import { resetRtl } from "@/test-helpers/rtl";
import { pinTimezone } from "@/test-helpers/tz";

beforeEach(() => resetRtl());

const mockReload = jest.fn();
const mockApi = jest.fn<Promise<unknown>, unknown[]>();

jest.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: 1 } } }) }));
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
jest.mock("@checkin/component-ui", () => ({
  ...jest.requireActual("@checkin/component-ui"),
  useViewer: () => ({ id: 1, isInventoryManager: true }),
}));
jest.mock("@checkin/bulk-donation/components/api", () => ({
  ...jest.requireActual("@checkin/bulk-donation/components/api"),
  useLoad: () => ({ data: [unloaded], error: null, reload: mockReload }),
  api: (...args: unknown[]) => mockApi(...args),
}));

const unloaded = {
  id: 4,
  donationDate: "2026-10-02",
  recordedByUsername: "ops-pat",
  recordedAt: "2026-10-02T20:00:00.000Z",
  inventoryLoadedAt: null,
  lines: [{ id: 1, gtin13: "0011111111116", description: "Drill", quantity: 2, valueCents: null, suggestedValueCents: null }],
};

function wrap() {
  return render(
    <MantineProvider>
      <ManualInKindPage />
    </MantineProvider>,
  );
}

beforeAll(() => {
  // jsdom has no ResizeObserver, which Mantine's Select uses.
  globalThis.ResizeObserver ||= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => jest.clearAllMocks());

describe("in-kind gifts without a receipt: retrying a failed load", () => {
  it("keeps Retry load after a failure that may pass later", async () => {
    mockApi.mockRejectedValue(new HttpError("Inventory is unavailable", 503));
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "Retry load" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ id: "Inventory is unavailable", color: "red" })));
    expect(screen.getByRole("button", { name: "Retry load" })).toBeEnabled();
  });

  it("turns the button off when inventory refuses the load, and shows the server's reason", async () => {
    mockApi.mockRejectedValue(new HttpError("This source was already applied with a different inventory delta.", 409));
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "Retry load" }));
    expect(await screen.findByRole("button", { name: "Can't be loaded: adjust stock by hand" })).toBeDisabled();
    expect(notifications.show).toHaveBeenCalledWith(
      expect.objectContaining({ id: "This source was already applied with a different inventory delta.", color: "red" }),
    );
    expect(mockReload).not.toHaveBeenCalled();
  });

  it("tells a viewer without permission they can't load, and keeps the load open for someone who can", async () => {
    mockApi.mockRejectedValue(new HttpError("Forbidden", 403));
    wrap();
    fireEvent.click(screen.getByRole("button", { name: "Retry load" }));
    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ id: "You don't have permission to load goods into inventory.", color: "red" }),
      ),
    );
    expect(screen.queryByRole("button", { name: "Can't be loaded: adjust stock by hand" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry load" })).toBeEnabled();
  });
});

describe("in-kind gifts in a browser west of the organization", () => {
  pinTimezone("America/Chicago");
  afterEach(() => { jest.useRealTimers(); });

  it("shows when a gift was recorded, and starts Date given, on the organization's day", () => {
    jest.useFakeTimers({ now: new Date("2026-10-02T20:00:00.000Z") });
    render(
      <MantineProvider>
        <TimezoneProvider value="Asia/Tokyo"><ManualInKindPage /></TimezoneProvider>
      </MantineProvider>,
    );

    expect(screen.getByText(/by ops-pat/)).toHaveTextContent("10/3/2026, 5:00:00 AM by ops-pat");
    expect(screen.getByLabelText(/Date given/)).toHaveValue("2026-10-03");
  });
});

describe("in-kind gifts without a receipt: checking the form before it is sent", () => {
  const CATALOG = [{ gtin13: "0011111111116", name: "Drill" }, { gtin13: "0022222222223", name: "Lathe" }];
  const QUANTITY_WORDS = "Enter a whole number from 1 to 100,000";
  const VALUE_WORDS = "Enter a value from $0.00 to $1,000,000.00";
  const TOTAL_WORDS = "The suggested values can total at most $1,000,000.00";

  beforeEach(() => {
    Element.prototype.scrollIntoView ||= () => {};
    mockApi.mockImplementation(async (path, init) => (init ? { inventoryLoaded: true } : CATALOG.filter((item) => String(path).includes(`q=${item.name}`))));
  });

  const box = (label: string | RegExp) => screen.getByLabelText(label);
  /** Types into a box and leaves it, as a person does before pressing the button. */
  function enter(label: string | RegExp, value: string) {
    fireEvent.change(box(label), { target: { value } });
    fireEvent.blur(box(label));
  }
  async function addItem(name: string) {
    fireEvent.change(screen.getByRole("textbox", { name: "Add a catalog item" }), { target: { value: name } });
    fireEvent.click(await screen.findByRole("option", { name: new RegExp(`^${name} \\(`) }));
  }
  async function fillIn() {
    wrap();
    enter(/^Donor first name/, "Jane");
    enter(/^Donor last name/, "Doe");
    enter(/^Donor's email/, "donor@example.org");
    enter(/^Date given/, "2026-10-01");
    await addItem("Drill");
    await addItem("Lathe");
  }
  const press = () => fireEvent.click(screen.getByRole("button", { name: "Record gift" }));
  const sent = () => mockApi.mock.calls.filter(([path]) => path === "/in-kind/manual").map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  const sentLines = async () => {
    await waitFor(() => expect(sent()).toHaveLength(1));
    return sent()[0].lines;
  };

  it("names the refused boxes on their own line, keeps what was typed and sends nothing, then sends the corrected gift", async () => {
    await fillIn();
    enter("Quantity of Lathe", "100001");
    enter("Suggested total value of Lathe", "-5");
    press();

    expect(box("Quantity of Lathe")).toHaveAccessibleDescription(QUANTITY_WORDS);
    expect(box("Quantity of Lathe")).toHaveValue("100001");
    expect(box("Suggested total value of Lathe")).toHaveAccessibleDescription(VALUE_WORDS);
    expect(box("Suggested total value of Lathe")).toHaveValue("-5");
    expect(box("Quantity of Drill")).toBeValid();
    expect(box("Suggested total value of Drill")).toBeValid();
    expect(sent()).toEqual([]);

    enter("Quantity of Lathe", "100000");
    enter("Suggested total value of Lathe", "12.5");
    expect(screen.queryByText(QUANTITY_WORDS)).toBeNull();
    press();
    await waitFor(() =>
      expect(sent()).toEqual([
        {
          donor: { firstName: "Jane", lastName: "Doe", companyName: null, email: "donor@example.org", noEmail: false },
          donationDate: "2026-10-01",
          lines: [
            { gtin13: "0011111111116", quantity: 1, description: "Drill", suggestedValueCents: null },
            { gtin13: "0022222222223", quantity: 100000, description: "Lathe", suggestedValueCents: 1250 },
          ],
        },
      ]),
    );
  });

  it("moves a line's message with the line when the one above it is removed", async () => {
    await fillIn();
    enter("Quantity of Lathe", "100001");
    fireEvent.click(screen.getByRole("button", { name: "Remove Drill" }));
    expect(box("Quantity of Lathe")).toHaveAccessibleDescription(QUANTITY_WORDS);
  });

  it("shows a total over the limit once for the gift and on no line, then sends the corrected gift", async () => {
    await fillIn();
    enter("Suggested total value of Drill", "600000");
    enter("Suggested total value of Lathe", "400000.01");
    press();

    expect(screen.getByRole("alert")).toHaveTextContent(TOTAL_WORDS);
    expect(box("Suggested total value of Drill")).toBeValid();
    expect(box("Suggested total value of Lathe")).toBeValid();
    expect(box("Suggested total value of Lathe")).toHaveValue("400000.01");
    expect(sent()).toEqual([]);

    enter("Suggested total value of Lathe", "400000");
    press();
    expect((await sentLines()).map((l: { suggestedValueCents: number }) => l.suggestedValueCents)).toEqual([60_000_000, 40_000_000]);
  });

  it("refuses a value too large to convert, beside its box", async () => {
    await fillIn();
    enter("Suggested total value of Drill", "9".repeat(400));
    press();
    expect(box("Suggested total value of Drill")).toHaveAccessibleDescription(VALUE_WORDS);
    expect(sent()).toEqual([]);
  });

  it("sends an emptied quantity as 1", async () => {
    await fillIn();
    enter("Quantity of Drill", "");
    press();
    expect((await sentLines())[0].quantity).toBe(1);
  });
});
