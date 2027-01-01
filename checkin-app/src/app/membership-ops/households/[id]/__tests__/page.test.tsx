type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl, resolvedParams, router, setSession } from "@/test-helpers/rtl";
import HouseholdDetailPage from "../page";

const ROUTE = "/api/membership-ops/households?id=7";
const params = resolvedParams({ id: "7" });

beforeEach(() => resetRtl());

describe("household detail page", () => {
  it("shows the household and its people", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", householdMembers: [{ id: 9, name: "Sam Rivera", programParticipants: [] }] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText("Rivera")).toBeInTheDocument();
    expect(screen.getByText("Sam Rivera")).toBeInTheDocument();
  });

  it("links each enrollment to its program", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", householdMembers: [
      { id: 9, name: "Sam Rivera", programParticipants: [{ status: "PENDING", program: { id: 12, name: "Robotics" } }] },
    ] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);
    expect(await screen.findByRole("link", { name: "Robotics (pending)" })).toHaveAttribute("href", "/program-ops/programs/12");
  });

  it("shows a rejection that counts against a member of an active household", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", orgMembership: { status: "ACTIVE" }, householdMembers: [
      { id: 9, name: "Sam Rivera", programParticipants: [], disputed: true },
      { id: 10, name: "Alex Rivera", programParticipants: [], disputed: false },
    ] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText("A background-check rejection counts against this household")).toBeInTheDocument();
    expect(screen.getByText(/^Sam Rivera: a rejection on their check review counts/)).toHaveTextContent("The membership stands until renewal.");
    expect(screen.queryByText(/Alex Rivera: a rejection/)).not.toBeInTheDocument();
  });

  it("shows no rejection notice when nobody is disputed", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", orgMembership: { status: "ACTIVE" }, householdMembers: [{ id: 9, name: "Sam Rivera", programParticipants: [], disputed: false }] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText("Sam Rivera")).toBeInTheDocument();
    expect(screen.queryByText("A background-check rejection counts against this household")).not.toBeInTheDocument();
  });

  it("labels the day each background check stops counting as its lapse date, past or future", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", bgValidUntil: "2099-09-01T00:00:00.000Z", householdMembers: [
      { id: 9, name: "Sam Rivera", programParticipants: [], bgValidUntil: "2020-09-01T00:00:00.000Z" },
    ] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText(/^BG check lapse date: .*2099/)).toBeInTheDocument();
    expect(screen.getByText(/^BG check lapse date: .*2020/)).toBeInTheDocument();
    expect(screen.queryByText(/BG valid until/)).not.toBeInTheDocument();
  });

  it.each([
    ["past", "2020-09-01T00:00:00.000Z", "Treehouse Member (lapsed)", "Treehouse Member"],
    ["still to come", "2099-09-01T00:00:00.000Z", "Treehouse Member", "Treehouse Member (lapsed)"],
  ])("labels an active household whose valid-until date is %s", async (_when, validUntil, shown, hidden) => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", orgMembership: { status: "ACTIVE" }, householdMembers: [] }, validUntil } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(hidden)).not.toBeInTheDocument();
  });

  it("says when the household does not exist", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: null } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText("Household not found.")).toBeInTheDocument();
  });

  it("shows a failed load as a failure, not as a missing household", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({});
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText("Couldn't load the household")).toBeInTheDocument();
    expect(screen.queryByText("Household not found.")).not.toBeInTheDocument();
  });

  it("lets a board member archive the household after confirming", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchSpy = mockFetchJson({
      [ROUTE]: { household: { id: 7, name: "Rivera", householdMembers: [] } },
      "/api/membership-ops/households/7/archive": { household: { id: 7 } },
    });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    fireEvent.click(await screen.findByRole("button", { name: "Archive household…" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive household" }));

    await waitFor(() => expect(fetchSpy).toHaveBeenCalledWith("/api/membership-ops/households/7/archive", expect.objectContaining({ method: "POST" })));
  });

  it("reloads the household after archiving, so the badge and button show the new state", async () => {
    setSession({ id: 1, isBoardMember: true });
    let archived = false;
    mockFetchJson({
      [ROUTE]: () => ({ household: { id: 7, name: "Rivera", archivedAt: archived ? "2026-11-01T00:00:00.000Z" : null, householdMembers: [] } }),
      "/api/membership-ops/households/7/archive": () => { archived = true; return { household: { id: 7 } }; },
    });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    fireEvent.click(await screen.findByRole("button", { name: "Archive household…" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive household" }));

    expect(await screen.findByRole("button", { name: "Unarchive household…" })).toBeInTheDocument();
    expect(screen.getByText(/^Archived/)).toBeInTheDocument();
  });

  it.each([
    ["the viewer's own household", 7, null, "You cannot archive your own household — someone outside your household must."],
    ["a denied household", 8, "DENIED", "A denied household cannot be archived."],
    ["a household with a current membership", 8, "ACTIVE", "This household has a current Treehouse membership. Revoke it before archiving the household."],
  ])("turns archive off for %s and says why", async (_label, householdId, status, reason) => {
    setSession({ id: 1, isBoardMember: true, householdId });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", orgMembership: status && { status }, householdMembers: [] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    const archive = await screen.findByRole("button", { name: "Archive household…" });
    expect(archive).toBeDisabled();
    expect(archive).toHaveAccessibleDescription(reason);
    expect(screen.getByText(reason)).toBeInTheDocument();
  });

  it("offers archive on another household whose membership was revoked", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 8 });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", orgMembership: { status: "REVOKED" }, householdMembers: [] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);
    expect(await screen.findByRole("button", { name: "Archive household…" })).toBeEnabled();
  });

  it("offers unarchive on the viewer's own household", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 7 });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", archivedAt: "2026-11-01T00:00:00.000Z", householdMembers: [] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);
    expect(await screen.findByRole("button", { name: "Unarchive household…" })).toBeEnabled();
  });

  it("turns Reset signing off on the viewer's own household", async () => {
    setSession({ id: 1, isBoardMember: true, householdId: 7 });
    mockFetchJson({ [ROUTE]: {
      household: { id: 7, name: "Rivera", householdMembers: [] },
      signing: { processId: 3, contractStarted: true, signerName: "Sam Rivera", contractSignedAt: null },
    } });
    renderWithProviders(<HouseholdDetailPage params={params} />);
    expect(await screen.findByRole("button", { name: "Reset signing…" })).toBeDisabled();
  });

  it("offers unarchive on an archived household", async () => {
    setSession({ id: 1, isBoardMember: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", archivedAt: "2026-11-01T00:00:00.000Z", householdMembers: [] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByRole("button", { name: "Unarchive household…" })).toBeInTheDocument();
    expect(screen.getByText(/^Archived/)).toBeInTheDocument();
  });

  it("shows no archive control to a sysadmin who is not on the Board", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ [ROUTE]: { household: { id: 7, name: "Rivera", householdMembers: [] } } });
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(await screen.findByText("Rivera")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /archive household/i })).not.toBeInTheDocument();
  });

  it("fetches nothing for anyone else", async () => {
    setSession({ id: 2, isKeyholder: true });
    const fetchSpy = mockFetchJson({});
    renderWithProviders(<HouseholdDetailPage params={params} />);

    expect(router.push).toHaveBeenCalledWith("/");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
