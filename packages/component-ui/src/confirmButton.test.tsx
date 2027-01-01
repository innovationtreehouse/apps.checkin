import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MantineProvider, Tooltip } from "@mantine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmButton } from "./index";

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => vi.unstubAllGlobals());

// env="test" turns the fade off, so a closed dialog leaves the page at once.
const show = (onConfirm: () => Promise<boolean>, icon?: string) =>
  render(
    <MantineProvider env="test">
      <ConfirmButton label="Delete rule" icon={icon} title="Delete this rule?" loss="Wood goes." onConfirm={onConfirm} />
    </MantineProvider>,
  );
const ask = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Delete rule" }));
  return screen.findByRole("dialog", { name: "Delete this rule?" });
};
const button = (dialog: HTMLElement, name: string) => within(dialog).getByRole<HTMLButtonElement>("button", { name });

describe("ConfirmButton", () => {
  it.each([["text", undefined], ["icon-only", "x"]])("asks on the first click of a %s button, saying what will be lost", async (_look, icon) => {
    const onConfirm = vi.fn(async () => true);
    show(onConfirm, icon);
    const dialog = await ask();
    expect(dialog.textContent).toContain("Wood goes.");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("does nothing when cancelled", async () => {
    const onConfirm = vi.fn(async () => true);
    show(onConfirm);
    fireEvent.click(button(await ask(), "Cancel"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("stays open and runs once while the action runs, then closes when it worked", async () => {
    let settle: (worked: boolean) => void = () => {};
    const onConfirm = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
    show(onConfirm);
    const dialog = await ask();
    const confirm = button(dialog, "Delete rule");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(button(dialog, "Cancel").disabled).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeNull();

    await act(async () => settle(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("stays open, ready to try again, when the action is refused", async () => {
    const onConfirm = vi.fn(async () => false);
    show(onConfirm);
    const dialog = await ask();
    await act(async () => { fireEvent.click(button(dialog, "Delete rule")); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeNull();
    expect(button(dialog, "Delete rule").disabled).toBe(false);
  });

  it("shows a wrapping tooltip", async () => {
    render(
      <MantineProvider env="test">
        <Tooltip label="Ends the approval.">
          <ConfirmButton label="Revoke" title="Revoke?" loss="The approval." onConfirm={async () => true} />
        </Tooltip>
      </MantineProvider>,
    );
    fireEvent.mouseEnter(screen.getByRole("button", { name: "Revoke" }));
    expect(await screen.findByText("Ends the approval.")).toBeTruthy();
  });
});
