type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { ModalsProvider } from "@mantine/modals";
import { renderWithProviders, mockFetchJson, resetRtl, setSession } from "@/test-helpers/rtl";
import { AgreementResignSection, type AgreementResignRow } from "../AgreementResignSection";

const row: AgreementResignRow = {
  kind: "HOUSEHOLD",
  householdId: 3,
  householdName: "Rivera Household",
  personId: null,
  personName: null,
  signedVersion: 7,
  minimumVersion: 8,
  requestOpen: true,
  processId: 42,
};

const renderSection = () => renderWithProviders(<ModalsProvider><AgreementResignSection /></ModalsProvider>);

beforeEach(() => resetRtl());

describe("AgreementResignSection", () => {
  it("records a paper signature for the row's open request after a confirm, and the row leaves the list", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 99 });
    let rows = [row];
    const fetchMock = mockFetchJson({
      "/api/membership-ops/applications/external": () => {
        rows = [];
        return { process: { id: 42 } };
      },
      "/api/membership-audit/agreement-resign": () => ({ rows }),
    });
    renderSection();

    fireEvent.click(await screen.findByRole("button", { name: "Record paper signature" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Rivera Household");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("applications/external"))).toBe(false);

    fireEvent.click(within(dialog).getByRole("button", { name: "Record paper signature" }));

    await waitFor(() => expect(screen.queryByText("Rivera Household")).toBeNull());
    const post = fetchMock.mock.calls.find(([url]) => String(url).includes("applications/external"));
    expect(post?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ processId: 42, action: "mark-contract" });
  });

  it("disables the button on the Board member's own household, with the reason", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 3 });
    mockFetchJson({ "/api/membership-audit/agreement-resign": { rows: [row] } });
    renderSection();

    expect(await screen.findByRole("button", { name: "Record paper signature" })).toBeDisabled();
    expect(screen.getByText(/can't record your own household's signature/)).toBeTruthy();
  });

  it("offers no button while no agreement is open", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 99 });
    mockFetchJson({ "/api/membership-audit/agreement-resign": { rows: [{ ...row, requestOpen: false, processId: null }] } });
    renderSection();

    await screen.findByText("No agreement open");
    expect(screen.queryByRole("button", { name: "Record paper signature" })).toBeNull();
  });
});
