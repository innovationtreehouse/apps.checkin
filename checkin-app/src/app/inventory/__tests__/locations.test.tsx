import { HttpError } from "@checkin/component-ui";
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import LocationsPage from "@checkin/local-inventory/pages/locations";
import { renderWithProviders } from "@/test-helpers/rtl";

jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));

const mockApi = jest.fn();
const mockReload = jest.fn();

jest.mock("@checkin/local-inventory/components/api", () => ({
  ...jest.requireActual("@checkin/local-inventory/components/api"),
  api: (...args: unknown[]) => mockApi(...args),
  useCanManage: () => true,
  useLoad: () => ({ data: [{ id: 7, name: "Bin" }], error: null, reload: mockReload }),
}));

beforeEach(() => {
  mockApi.mockReset();
  mockReload.mockClear();
  jest.mocked(notifications.show).mockClear();
});

async function addLocation(name: string) {
  // env="test" renders dialogs inline, not through a portal, and turns the fade off, so a closed one leaves the page at once.
  renderWithProviders(<MantineProvider env="test"><LocationsPage /></MantineProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByRole("textbox", { name: /^Name/ }), { target: { value: name } });
  fireEvent.click(dialog.getByRole("button", { name: "Create" }));
}

describe("Adding a location", () => {
  it("saves the name, says so, closes the form and reads the list again", async () => {
    mockApi.mockResolvedValue({});
    await addLocation("Shelf");

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mockApi.mock.calls).toEqual([["/locations", { method: "POST", body: JSON.stringify({ name: "Shelf" }) }]]);
    expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "green", message: "Location created" }));
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it("shows why a name was refused and keeps the form open with what was typed", async () => {
    mockApi.mockRejectedValue(new HttpError("name is required", 400));
    await addLocation("  ");

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "name is required" })));
    expect(within(screen.getByRole("dialog")).getByRole("textbox", { name: /^Name/ })).toHaveValue("  ");
    expect(mockReload).not.toHaveBeenCalled();
  });
});
