jest.mock("next/navigation", () => jest.requireActual("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
jest.mock("@/hooks/useTodoCounts", () => ({ useTodoCounts: () => null, useTodoCountsRefresh: () => {} }));
// next/link calls onNavigate only under the app router, which jsdom has none of.
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ onNavigate, href, children }: { onNavigate?: (e: React.MouseEvent) => void; href: string; children: React.ReactNode }) =>
    <a href={href} onClick={(e) => { onNavigate?.(e); e.preventDefault(); }}>{children}</a>,
}));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ModalsProvider } from "@mantine/modals";
import AppFrame from "@/components/AppFrame";
import { UnsavedChangesProvider, shallowEqual, useUnsavedGuard } from "@/components/UnsavedChangesProvider";
import { pressFromKeyboard, renderWithProviders, resetRtl, router, setSession } from "@/test-helpers/rtl";

function Form({ dirty }: { dirty: boolean }) {
  useUnsavedGuard(dirty);
  return null;
}

describe("leaving a page through the app frame", () => {
  const openProfile = async (dirty: boolean) => {
    resetRtl();
    setSession({ id: 1 });
    renderWithProviders(<ModalsProvider><UnsavedChangesProvider><AppFrame><Form dirty={dirty} /></AppFrame></UnsavedChangesProvider></ModalsProvider>);
    const link = (await screen.findAllByRole("link", { name: "My Profile" }))[0];
    pressFromKeyboard(link);
    return link;
  };

  it("asks nothing on a clean page", async () => {
    await openProfile(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("goes to the link's page once the user confirms leaving unsaved changes", async () => {
    await openProfile(true);
    const dialog = await screen.findByRole("dialog", { name: "Leave without saving?" });
    expect(router.push).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Leave without saving" }));
    expect(router.push).toHaveBeenCalledWith("/profile");
  });

  it("stays on Cancel, and returns focus to the link", async () => {
    const link = await openProfile(true);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(link).toHaveFocus());
    expect(router.push).not.toHaveBeenCalled();
  });
});

describe("shallowEqual (unsaved-changes dirty compare)", () => {
  const base = { fee: "10.00", months: "12", code: "", boundary: "" };

  it("is equal to an identical snapshot (clean form → not dirty)", () => {
    expect(shallowEqual(base, { ...base })).toBe(true);
  });

  it("detects a changed value (edited field → dirty)", () => {
    expect(shallowEqual(base, { ...base, fee: "20.00" })).toBe(false);
  });

  it("does not coerce types ('12' !== 12)", () => {
    expect(shallowEqual({ n: "12" }, { n: 12 })).toBe(false);
  });

  it("treats differing key counts as not equal", () => {
    expect(shallowEqual({ a: "1" }, { a: "1", b: "2" })).toBe(false);
  });

  it("handles null values", () => {
    expect(shallowEqual({ a: null }, { a: null })).toBe(true);
    expect(shallowEqual({ a: null }, { a: "" })).toBe(false);
  });
});
