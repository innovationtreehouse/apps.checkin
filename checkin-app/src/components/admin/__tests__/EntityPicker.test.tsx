import { render, screen, fireEvent, waitForElementToBeRemoved } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { EntityPicker } from "../EntityPicker";

// Mantine's MantineProvider touches matchMedia, which jsdom doesn't implement.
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
});

type Opt = { id: number; name: string };

function renderPicker(props: Partial<React.ComponentProps<typeof EntityPicker<Opt>>> = {}) {
  const defaults = {
    search: jest.fn().mockResolvedValue([] as Opt[]),
    onSelect: jest.fn(),
    onClear: jest.fn(),
    selectedId: null,
    getOptionLabel: (o: Opt) => o.name,
    placeholder: "Search...",
    debounceMs: 0,
  };
  const merged = { ...defaults, ...props };
  render(
    <MantineProvider>
      <EntityPicker<Opt> {...merged} />
    </MantineProvider>,
  );
  return merged;
}

describe("EntityPicker", () => {
  it("shows an option it may not take disabled, with the reason, and ignores a click on it", async () => {
    const search = jest.fn().mockResolvedValue([{ id: 5, name: "Acme" }, { id: 6, name: "Beta" }]);
    const onSelect = jest.fn();
    renderPicker({ search, onSelect, getOptionDisabledReason: (o: Opt) => (o.id === 5 ? "Not a member" : null) });

    fireEvent.change(screen.getByPlaceholderText("Search..."), { target: { value: "a" } });
    fireEvent.click(await screen.findByText("Acme"));
    expect(screen.getByText("Not a member")).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Beta"));
    expect(onSelect).toHaveBeenCalledWith({ id: 6, name: "Beta" });
  });

  it("says more may match only when the list is as long as its limit", async () => {
    const search = jest.fn().mockResolvedValue([{ id: 5, name: "Acme" }, { id: 6, name: "Beta" }]);
    renderPicker({ search, limit: 2 });
    fireEvent.change(screen.getByPlaceholderText("Search..."), { target: { value: "a" } });
    expect(await screen.findByText(/Showing 2 matches. More may match/)).toBeTruthy();

    search.mockResolvedValue([{ id: 5, name: "Acme" }]);
    fireEvent.change(screen.getByPlaceholderText("Search..."), { target: { value: "ac" } });
    await waitForElementToBeRemoved(() => screen.queryByText("Beta"));
    expect(screen.queryByText(/More may match/)).toBeNull();
  });

  it("searches on input and selects a clicked option", async () => {
    const search = jest.fn().mockResolvedValue([{ id: 5, name: "Acme" }]);
    const onSelect = jest.fn();
    renderPicker({ search, onSelect });

    fireEvent.change(screen.getByPlaceholderText("Search..."), { target: { value: "ac" } });
    fireEvent.click(await screen.findByText("Acme"));

    expect(search).toHaveBeenCalledWith("ac");
    expect(onSelect).toHaveBeenCalledWith({ id: 5, name: "Acme" });
  });

  it("shows the selected label with a Clear button and does not search while selected", () => {
    const search = jest.fn();
    const onClear = jest.fn();
    renderPicker({ search, onClear, selectedId: 5, selectedLabel: "Acme Household" });

    expect(screen.getByDisplayValue("Acme Household")).toBeTruthy();
    fireEvent.click(screen.getByText("Clear"));

    expect(onClear).toHaveBeenCalled();
    expect(search).not.toHaveBeenCalled();
  });

  it("does not search below minChars", async () => {
    const search = jest.fn().mockResolvedValue([]);
    renderPicker({ search, minChars: 3 });

    fireEvent.change(screen.getByPlaceholderText("Search..."), { target: { value: "ab" } });
    // give the (zero-delay) debounce a chance to fire
    await new Promise((r) => setTimeout(r, 10));

    expect(search).not.toHaveBeenCalled();
  });

  it("clears the results once the query drops below minChars", async () => {
    const search = jest.fn().mockResolvedValue([{ id: 5, name: "Acme" }]);
    renderPicker({ search, minChars: 2 });
    const input = screen.getByPlaceholderText("Search...");

    fireEvent.change(input, { target: { value: "ac" } });
    expect(await screen.findByText("Acme")).toBeTruthy();

    fireEvent.change(input, { target: { value: "a" } });
    expect(screen.queryByText("Acme")).toBeNull();
  });
});
