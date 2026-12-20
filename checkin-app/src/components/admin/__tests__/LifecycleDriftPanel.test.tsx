import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import { LifecycleDriftPanel } from "../LifecycleDriftPanel";

beforeEach(() => resetRtl());

const ROUTE = "/api/system-status/lifecycle";
const violation = { model: "ProgramParticipant", key: "program 3 / person 9", status: "PENDING", invariant: "I1", tier: "invariant", title: "I1", programId: 3, applications: [], acknowledgement: null };

describe("LifecycleDriftPanel", () => {
  it("lists each off-diagram row with the scanned count", async () => {
    mockFetchJson({ [ROUTE]: { violations: [violation], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText(/1 off-diagram of 40 scanned, 0 of them holding back/)).toBeInTheDocument();
    expect(screen.getByText("I1")).toBeInTheDocument();
    expect(screen.getByText("program 3 / person 9")).toBeInTheDocument();
    expect(screen.getByText("status PENDING")).toBeInTheDocument();
  });

  it("keeps an acknowledged row, with who dismissed it and their note", async () => {
    const acknowledged = { ...violation, key: "process 12", invariant: "intake-is-unpaid", acknowledgement: { by: "Pat Admin", at: "2026-12-01T15:00:00.000Z", note: "Known legacy row" } };
    mockFetchJson({ [ROUTE]: { violations: [violation, acknowledged], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText("process 12")).toBeInTheDocument();
    expect(screen.getByText(/Acknowledged by Pat Admin on .*: Known legacy row/)).toBeInTheDocument();
    expect(screen.getAllByText(/Acknowledged by/)).toHaveLength(1);
  });

  it("counts the findings the next status release waits on, and names each", async () => {
    const gate = { ...violation, model: "OrgMembershipProcess", key: "process 7", status: "PENDING_PAYMENT", invariant: "track-check-gate", tier: "gate", title: "Stored household check disagrees with the people's checks" };
    mockFetchJson({ [ROUTE]: { violations: [violation, gate], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText(/2 off-diagram of 40 scanned, 1 of them holding back/)).toBeInTheDocument();
    expect(screen.getByText("Stored household check disagrees with the people's checks")).toBeInTheDocument();
  });

  it("gives a finding its class's action and a link to each application it names", async () => {
    const gate = {
      ...violation, model: "MembershipPayment", key: "order 55", status: "PAID, PAID", invariant: "payment-order-on-two-rows", tier: "gate",
      title: "Store order recorded on more than one payment record", programId: null,
      applications: [{ id: 16, household: "Rivera" }, { id: 17, household: null }],
    };
    mockFetchJson({ [ROUTE]: { violations: [gate], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText(/Open the order in the store, find which application it paid/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Rivera: application #16" })).toHaveAttribute("href", "/membership-ops/applications#application-16");
    expect(screen.getByRole("link", { name: "Household not found: application #17" })).toHaveAttribute("href", "/membership-ops/applications#application-17");
    expect(screen.queryByRole("link", { name: /Roster tab/ })).not.toBeInTheDocument();
  });

  it("links an enrollment finding to its program's roster, with no action line for a machine invariant", async () => {
    mockFetchJson({ [ROUTE]: { violations: [violation], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByRole("link", { name: "Program #3 (Roster tab)" })).toHaveAttribute("href", "/program-ops/programs/3");
    expect(screen.queryByRole("link", { name: /application #/ })).not.toBeInTheDocument();
  });

  it("lists accepted, known and information-only findings under their own headings, outside the count", async () => {
    const accepted = { ...violation, model: "OrgMembershipProcess", key: "process 8", status: "INTAKE", invariant: "accepted-blocked-before-submit", tier: "accepted", title: "Not yet submitted" };
    const info = { ...violation, model: "OrgMembershipProcess", key: "process 9", status: "ARCHIVED", invariant: "info-activated-then-closed", tier: "info", title: "Closed after it was active" };
    mockFetchJson({ [ROUTE]: { violations: [accepted, info], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText(/Nothing needs a human. The 2 finding\(s\) below are listed for reading and are not counted./)).toBeInTheDocument();
    expect(screen.queryByText(/No off-diagram rows/)).not.toBeInTheDocument();
    expect(screen.getByText("Accepted (1)")).toBeInTheDocument();
    expect(screen.getByText("For information (1)")).toBeInTheDocument();
    expect(screen.queryByText(/Known \(/)).not.toBeInTheDocument();
    expect(screen.getByText("process 8")).toBeInTheDocument();
  });

  it("reads clean when no row is off-diagram", async () => {
    mockFetchJson({ [ROUTE]: { violations: [], scanned: 40 } });
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText(/No off-diagram rows/)).toBeInTheDocument();
    expect(screen.getByText(/Scanned 40 enrollment/)).toBeInTheDocument();
  });

  it("shows a load error, not a false all-clear", async () => {
    mockFetchJson({});
    renderWithProviders(<LifecycleDriftPanel />);

    expect(await screen.findByText("Couldn't load lifecycle status")).toBeInTheDocument();
    expect(screen.queryByText(/No off-diagram rows/)).not.toBeInTheDocument();
  });

  it("Retry clears the error and shows the reloaded data", async () => {
    mockFetchJson({});
    renderWithProviders(<LifecycleDriftPanel />);
    await screen.findByText("Couldn't load lifecycle status");

    mockFetchJson({ [ROUTE]: { violations: [], scanned: 40 } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText(/No off-diagram rows/)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load lifecycle status")).not.toBeInTheDocument();
  });
});
