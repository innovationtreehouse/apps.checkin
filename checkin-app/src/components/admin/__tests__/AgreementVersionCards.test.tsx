import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications, notificationsStore } from "@mantine/notifications";
import { renderWithProviders, resetRtl } from "@/test-helpers/rtl";
import { AgreementVersionCards, type AgreementMinimumChangeRow, type AgreementVersionRow } from "../AgreementVersionCards";

const row = (document: AgreementVersionRow["document"], version: number, minimumVersion: number): AgreementVersionRow => ({
  document, version, minimumVersion, s3Key: `k/${version}.pdf`, sha256: `sha-${version}`, byteSize: 100, pageCount: 3, resignTiming: null, note: null, adoptedAt: "2026-11-01T12:00:00.000Z",
});

const VERSIONS = { versions: [row("MEMBERSHIP", 7, 7), row("MEMBERSHIP", 8, 7), row("KEY_VOLUNTEER", 2, 2)] };

/** A fetch that serves the version and minimum-change lists and answers each POST from `posts` in turn. */
function serve(posts: { status: number; body: unknown }[], changes: AgreementMinimumChangeRow[] = []) {
  const fn = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      const next = posts.shift()!;
      return new Response(JSON.stringify(next.body), { status: next.status });
    }
    if (String(input).includes("agreement-minimum")) return new Response(JSON.stringify({ changes }));
    return new Response(JSON.stringify(VERSIONS));
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => resetRtl());
afterEach(() => act(() => notifications.clean()));

describe("AgreementVersionCards", () => {
  it("shows each agreement's current version and minimum, and no adopt button without the Board role", async () => {
    serve([]);
    renderWithProviders(<AgreementVersionCards canAdopt={false} />);
    expect(await screen.findByText("Membership agreement")).toBeInTheDocument();
    expect(screen.getByText("Key Volunteer Agreement")).toBeInTheDocument();
    expect(await screen.findAllByText("Current version:", { exact: false })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: /Adopt version/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Raise minimum" })).not.toBeInTheDocument();
  });

  it("shows a minimum change made after the current version as the minimum that counts, with its history", async () => {
    const change: AgreementMinimumChangeRow = { document: "MEMBERSHIP", minimumVersion: 8, resignTiming: "NOW", note: "Section 4 binds every adult", changedAt: "2026-11-20T12:00:00.000Z" };
    serve([], [change, { ...change, minimumVersion: 6, resignTiming: null, note: "older", changedAt: "2026-10-01T12:00:00.000Z" }]);
    renderWithProviders(<AgreementVersionCards canAdopt={false} />);
    const card = within((await screen.findByText("Membership agreement")).closest(".mantine-Card-root") as HTMLElement);
    expect(await card.findByText("Minimum changes without a new file")).toBeInTheDocument();
    expect(card.getByText("Section 4 binds every adult")).toBeInTheDocument();
    expect(card.getByText("Minimum that counts:", { exact: false }).querySelectorAll("strong")[1]).toHaveTextContent("8");
  });

  it("raises the membership minimum without a new file, with the Board's timing", async () => {
    const change: AgreementMinimumChangeRow = { document: "MEMBERSHIP", minimumVersion: 8, resignTiming: "NOW", note: null, changedAt: "2026-11-20T12:00:00.000Z" };
    const fetch = serve([{ status: 200, body: { changed: true, previousMinimumVersion: 7, requestsCancelled: 2, agreementsOpened: 5, change } }]);
    renderWithProviders(<AgreementVersionCards canAdopt />);

    const card = within((await screen.findByText("Membership agreement")).closest(".mantine-Card-root") as HTMLElement);
    const kvaCard = within(screen.getByText("Key Volunteer Agreement").closest(".mantine-Card-root") as HTMLElement);
    fireEvent.click(await card.findByRole("button", { name: "Raise minimum" }));
    // The KVA's minimum is already its current version, so there is nothing to raise.
    expect(kvaCard.queryByRole("button", { name: "Raise minimum" })).not.toBeInTheDocument();
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Raise the Membership agreement minimum")).toBeInTheDocument();
    fireEvent.click(dialog.getByLabelText("Now"));
    fireEvent.click(dialog.getByRole("button", { name: "Raise minimum to 8" }));

    await waitFor(() =>
      expect(notificationsStore.getState().notifications[0]).toMatchObject({ color: "green" }),
    );
    const posts = fetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(String(posts[0][0])).toContain("/api/settings/membership/agreement-minimum");
    expect(JSON.parse(String(posts[0][1]?.body))).toEqual({ document: "MEMBERSHIP", minimumVersion: 8, resignTiming: "NOW", note: null });
  });

  it("checks the file, shows its fingerprint, then adopts with that fingerprint", async () => {
    const preview = { adopted: false, previousMinimumVersion: 2, requestsCancelled: 0, agreementsOpened: 0, version: { ...row("KEY_VOLUNTEER", 3, 2), sha256: "f00d", adoptedAt: null } };
    const fetch = serve([
      { status: 200, body: preview },
      { status: 200, body: { ...preview, adopted: true, requestsCancelled: 1, agreementsOpened: 4 } },
    ]);
    renderWithProviders(<AgreementVersionCards canAdopt />);

    fireEvent.click(await screen.findByRole("button", { name: "Adopt version 3" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Check the file" }));
    expect(await dialog.findByText("f00d")).toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "Adopt version 3" }));

    await waitFor(() =>
      expect(notificationsStore.getState().notifications[0]).toMatchObject({ color: "green" }),
    );
    const posts = fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toEqual([
      { document: "KEY_VOLUNTEER", minimumVersion: 2, resignTiming: null, note: null, sha256: null },
      { document: "KEY_VOLUNTEER", minimumVersion: 2, resignTiming: null, note: null, sha256: "f00d" },
    ]);
  });

  it("shows a refusal as a red chip in the route's words", async () => {
    serve([{ status: 409, body: { error: "No file at agreements/membership/9.pdf." } }]);
    renderWithProviders(<AgreementVersionCards canAdopt />);

    fireEvent.click(await screen.findByRole("button", { name: "Adopt version 9" }));
    fireEvent.click(await screen.findByRole("button", { name: "Check the file" }));
    await waitFor(() =>
      expect(notificationsStore.getState().notifications[0]).toMatchObject({ message: "No file at agreements/membership/9.pdf.", color: "red" }),
    );
  });
});
