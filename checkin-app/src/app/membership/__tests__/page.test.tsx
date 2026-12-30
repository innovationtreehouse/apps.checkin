// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories run hoisted, before imports exist
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn() } }));
// Renders the real panel and records its props, so a test can call onSave/onSubmit past disabled buttons.
jest.mock("../IntakePanel", () => {
  const { createElement } = jest.requireActual<typeof import("react")>("react");
  const actual = jest.requireActual<typeof import("../IntakePanel")>("../IntakePanel");
  return { __esModule: true, default: jest.fn((props: Parameters<typeof actual.default>[0]) => createElement(actual.default, props)) };
});

import { act, screen, fireEvent, waitFor } from "@testing-library/react";
import IntakePanel from "../IntakePanel";
import { UnsavedChangesProvider } from "@/components/UnsavedChangesProvider";
import { notifications } from "@mantine/notifications";
import { renderWithProviders, mockFetchJson, setSession, setCheckinEnv, resetRtl } from "@/test-helpers/rtl";
import { jsonBody } from "@/test-helpers/jsonBody";
import { invalidateLoads, NETWORK_FAILURE_TEXT, ViewerProvider } from "@checkin/component-ui";
import { viewerFromSession } from "@/components/AuthProvider";
import TodoCard from "@/components/TodoCard";
import { settleAfter } from "@/test-helpers/settle";
import { ORG_DOMAIN } from "@/lib/config";
import MembershipPage from "../page";

beforeEach(() => { resetRtl(); sessionStorage.clear(); (notifications.show as jest.Mock).mockClear(); });
afterEach(() => window.history.pushState({}, "", "/"));

const emptyPrefill = { household: null, primaryParent: null, secondaryParent: null, children: [] };

function state(overrides: Record<string, unknown>) {
  return {
    hasHousehold: false,
    isLead: true,
    hasAdultLead: true,
    membershipStatus: null,
    process: null,
    external: null,
    ...emptyPrefill,
    ...overrides,
  };
}

describe("membership page", () => {
  it("prompts sign-in when unauthenticated", async () => {
    renderWithProviders(<MembershipPage />);
    expect(await screen.findByText("Join the Treehouse")).toBeInTheDocument();
  });

  it("shows the active-member card when there's no process and membership is active", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ membershipStatus: "ACTIVE" }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("You're a Treehouse Member 🎉", { exact: false })).toBeInTheDocument();
  });

  it("starts an application from the become-a-member card", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return { ok: true, ...jsonBody(({ state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) })) } as Response;
      }
      return { ok: true, ...jsonBody(state({})) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Start application" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership", expect.objectContaining({ method: "POST" })),
    );
    expect(await screen.findByText("Your household")).toBeInTheDocument();
  });

  it("hides the Start button and shows a note for a non-lead member", async () => {
    setSession({ id: 2 });
    mockFetchJson({ "/api/membership": state({ isLead: false }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Only a household lead can start the membership application.", { exact: false })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start application" })).not.toBeInTheDocument();
  });

  it("tells a household with no adult lead that an adult must sign up, in place of Start", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ hasAdultLead: false }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("A parent or other adult needs to sign up and add you before your household can apply.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start application" })).not.toBeInTheDocument();
  });

  it("tells a staff account to use a personal email, in place of Start", async () => {
    setSession({ id: 1, email: `front-desk@${ORG_DOMAIN}` });
    mockFetchJson({ "/api/membership": state({}) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText(/This is a staff account/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start application" })).not.toBeInTheDocument();
  });

  it("lets a lead with no age on file start, since the form asks for it", async () => {
    setSession({ id: 1 });
    const primaryParent = { id: 1, name: "P", email: null, dob: null, over25: false, allergies: null };
    mockFetchJson({ "/api/membership": state({ hasAdultLead: false, primaryParent }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByRole("button", { name: "Start application" })).toBeInTheDocument();
    expect(screen.queryByText("A parent or other adult needs to sign up and add you before your household can apply.")).not.toBeInTheDocument();
  });

  it("fills the intake form and saves progress", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership/intake": { state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }), rejections: [] },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    expect(screen.getAllByText(/Printed on name badges exactly as typed/).length).toBeGreaterThan(0);

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByLabelText("City", { exact: false }), { target: { value: "Austin" } });
    fireEvent.change(screen.getByLabelText("State", { exact: false }), { target: { value: "TX" } });
    fireEvent.change(screen.getByLabelText("ZIP", { exact: false }), { target: { value: "78701" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/intake", expect.objectContaining({ method: "PATCH" })),
    );
    expect(await screen.findByText("Progress saved.")).toBeInTheDocument();
  });

  it("submits the intake form and advances to the next step", async () => {
    setSession({ id: 1 });
    const submitted = state({ process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" }, external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null } });
    let current = state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } });
    const fetchMock = mockFetchJson({
      "/api/membership/intake/submit": () => { current = submitted; return { state: submitted }; },
      "/api/membership/intake": () => ({ state: current, rejections: [] }),
      "/api/membership": () => current,
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByLabelText("City", { exact: false }), { target: { value: "Austin" } });
    fireEvent.change(screen.getByLabelText("State", { exact: false }), { target: { value: "TX" } });
    fireEvent.change(screen.getByLabelText("ZIP", { exact: false }), { target: { value: "78701" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/intake/submit", expect.objectContaining({ method: "POST" })),
    );
    expect(await screen.findByText("Sign & start your background check", { exact: false })).toBeInTheDocument();
  });

  it("renders PENDING_EXTERNAL_ACTION and starts signing", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership/contract/sign": { url: "https://sign.example/doc" },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: "https://averity.example/consent" },
      }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Sign & start your background check", { exact: false });

    expect(screen.getByText("Background check started")).toBeInTheDocument();
    expect(screen.getByText(/Not yet\. Start a household lead/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Sign your membership agreement/ }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/contract/sign", expect.objectContaining({ method: "POST" })),
    );
  });

  it("shows the agreement step's check as started once a lead's check is", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: false, checkStarted: true, bgCleared: false, deepLinkUrl: "https://averity.example/consent" },
      }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText(/Background check started — we/)).toBeInTheDocument();
  });

  it("renders PENDING_EXTERNAL_ACTION with a cleared background check", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        // deepLinkUrl still set (the server keeps returning it) to prove the reopen
        // link is hidden because the household is cleared, not because it's absent.
        external: { contractSigned: true, contractStarted: true, checkStarted: false, bgCleared: true, deepLinkUrl: "https://averity.example/consent" },
      }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Agreement signed — thank you!")).toBeInTheDocument();
    expect(screen.getByText("Background check")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Reopen the Averity consent form/ })).not.toBeInTheDocument();
  });

  it("renders PENDING_PAYMENT with a checkout link", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" }, external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: false, deepLinkUrl: null } }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("$125.00", { exact: false })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Pay here with Shopify/ })).toHaveAttribute("href", "https://shop.example/checkout");
  });

  it.each([
    ["shows the finance contact address as a mailto link when it is set", "finance@example.org"],
    ["shows no finance address when the setting is unset", null],
  ])("%s", async (_name, financeContactEmail) => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout", financeContactEmail },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" }, external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null } }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("$125.00", { exact: false })).toBeInTheDocument();
    if (financeContactEmail) {
      expect(screen.getByRole("link", { name: financeContactEmail })).toHaveAttribute("href", `mailto:${financeContactEmail}`);
    } else {
      expect(screen.queryByText(/For any questions/)).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: /@/ })).not.toBeInTheDocument();
    }
  });

  // ── non-lead household members see progress, never a lead-only task ────────
  it("hides the intake form from a non-lead household member", async () => {
    setSession({ id: 2 });
    mockFetchJson({ "/api/membership": state({ isLead: false, process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Membership application in progress")).toBeInTheDocument();
    expect(screen.queryByText("Your household")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save progress" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit & continue" })).not.toBeInTheDocument();
  });

  it("reads a non-lead's state, whose lead-only fields are absent rather than null", async () => {
    setSession({ id: 2 });
    mockFetchJson({
      "/api/membership": {
        personId: 2,
        hasHousehold: true,
        isLead: false,
        hasAdultLead: true,
        membershipStatus: "NONE",
        membershipLapsed: false,
        renewalNotOpenNotice: null,
        hasEmergencyContact: true,
        process: { householdId: 7, id: 1, kind: "INITIAL", status: "INTAKE" },
        external: null,
        personAgreement: null,
        ownBackgroundCheck: { personId: 2, checkStarted: false, deepLinkUrl: null },
        household: { id: 7, name: "Rivera", line1: "1 Elm St", line2: null, city: "Springfield", state: "OR", postalCode: "97477" },
        primaryParent: null,
        secondaryParent: null,
        children: [{ id: 2, name: "Kit" }],
      },
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Membership application in progress")).toBeInTheDocument();
    expect(screen.queryByText("Your household")).not.toBeInTheDocument();
  });

  it("hides contract signing from a non-lead household member", async () => {
    setSession({ id: 2 });
    mockFetchJson({
      "/api/membership": state({
        isLead: false,
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: "https://averity.example/consent" },
      }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Membership application in progress")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Sign your membership agreement/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("hides the renewal confirmation from a non-lead household member", async () => {
    setSession({ id: 2 });
    mockFetchJson({ "/api/membership": state({ isLead: false, process: { id: 1, kind: "RENEWAL", status: "PENDING_RENEWAL" } }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Your household is up for renewal")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Renew now" })).not.toBeInTheDocument();
  });

  it("hides the membership fee and the checkout link from a non-lead household member", async () => {
    setSession({ id: 2 });
    const fetchMock = mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": state({
        isLead: false,
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Membership application in progress")).toBeInTheDocument();
    expect(screen.queryByText("$125.00", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Pay here with Shopify/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Request a scholarship or payment plan/ })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/api/membership/payment"))).toBe(false);
  });

  it("renders PENDING_BG_CLEARANCE", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_BG_CLEARANCE" } }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Payment received 🎉", { exact: false })).toBeInTheDocument();
  });

  it("renders the default in-progress card for other statuses", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "BLOCKED" } }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Application in progress")).toBeInTheDocument();
  });

  it("renders the renewal prompt and starts a renewal", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership/renew": { ok: true },
      "/api/membership": state({ process: { id: 1, kind: "RENEWAL", status: "PENDING_RENEWAL" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Time to renew");

    fireEvent.click(screen.getByRole("button", { name: "Renew now" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/renew", expect.objectContaining({ method: "POST" })),
    );
  });

  it("offers an active household's lead the Renew button when its renewal can open, and opens it", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership/renew": { process: { id: 5, kind: "RENEWAL", status: "PENDING_RENEWAL" } },
      "/api/membership": state({ membershipStatus: "ACTIVE", mayOpenRenewal: true }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Renew your membership");
    expect(screen.queryByText("You're a Treehouse Member 🎉", { exact: false })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Renew" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/renew", expect.objectContaining({ method: "POST", body: JSON.stringify({ open: true }) })),
    );
  });

  it("tells a lapsed household whose renewal can't open yet to contact the board, not that it's a member", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership": state({ membershipStatus: "ACTIVE", renewalNotOpenNotice: "Renewal for 2026-2027 isn't open yet. Please contact the board." }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Your membership has lapsed")).toBeInTheDocument();
    expect(screen.getByText("Renewal for 2026-2027 isn't open yet. Please contact the board.")).toBeInTheDocument();
    expect(screen.queryByText("You're a member 🎉", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Renew" })).not.toBeInTheDocument();
  });

  it("tells a non-lead of a lapsed household with no renewal open that it has lapsed, not that it's active", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ membershipStatus: "ACTIVE", membershipLapsed: true, isLead: false }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Your membership has lapsed")).toBeInTheDocument();
    expect(screen.getByText("Your household lead can renew it here", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText("Your household membership is active", { exact: false })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Renew" })).not.toBeInTheDocument();
  });

  it("renders the renewal-pending-background-check state", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ process: { id: 1, kind: "RENEWAL", status: "RENEWAL_PENDING_BG" } }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Renewal in progress")).toBeInTheDocument();
  });

  describe("a revoked household with its renewal still open", () => {
    const revoked = (status: string, overrides: Record<string, unknown> = {}) =>
      state({ membershipStatus: "REVOKED", process: { id: 1, kind: "RENEWAL", status }, ...overrides });

    it("tells the lead the membership has lapsed and that renewing restores it", async () => {
      setSession({ id: 1 });
      mockFetchJson({ "/api/membership": revoked("PENDING_RENEWAL") });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText("Your membership has lapsed")).toBeInTheDocument();
      expect(screen.getByText(/pay to restore your membership/)).toBeInTheDocument();
      expect(screen.queryByText("Time to renew")).not.toBeInTheDocument();
      expect(screen.queryByText(/still an active member/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Renew now" })).toBeInTheDocument();
    });

    it("tells a non-lead the membership has lapsed, not that it stays active", async () => {
      setSession({ id: 2 });
      mockFetchJson({ "/api/membership": revoked("PENDING_RENEWAL", { isLead: false }) });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText("Your membership has lapsed")).toBeInTheDocument();
      expect(screen.getByText(/Once it's confirmed and paid, your membership is restored/)).toBeInTheDocument();
      expect(screen.queryByText(/stays active/)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Renew now" })).not.toBeInTheDocument();
    });

    it("does not say the membership stays active while the background check is re-confirmed", async () => {
      setSession({ id: 1 });
      mockFetchJson({ "/api/membership": revoked("RENEWAL_PENDING_BG") });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText(/Paying restores your membership/)).toBeInTheDocument();
      expect(screen.queryByText(/stays active/)).not.toBeInTheDocument();
    });

    it("does not say the membership stays active at the signing step", async () => {
      setSession({ id: 1 });
      mockFetchJson({ "/api/membership": revoked("PENDING_EXTERNAL_ACTION") });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText(/paying restores your membership/)).toBeInTheDocument();
      expect(screen.queryByText(/stays active/)).not.toBeInTheDocument();
    });
  });

  describe("an active household past its coverage date with its renewal open", () => {
    const lapsed = (status: string, overrides: Record<string, unknown> = {}) =>
      state({ membershipStatus: "ACTIVE", membershipLapsed: true, process: { id: 1, kind: "RENEWAL", status }, ...overrides });

    it("tells the lead the membership has lapsed and that renewing restores it", async () => {
      setSession({ id: 1 });
      mockFetchJson({ "/api/membership": lapsed("PENDING_RENEWAL") });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText("Your membership has lapsed")).toBeInTheDocument();
      expect(screen.getByText(/pay to restore your membership/)).toBeInTheDocument();
      expect(screen.queryByText("Time to renew")).not.toBeInTheDocument();
      expect(screen.queryByText(/still an active member/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Renew now" })).toBeInTheDocument();
    });

    it("tells a non-lead the membership has lapsed, not that it stays active", async () => {
      setSession({ id: 2 });
      mockFetchJson({ "/api/membership": lapsed("PENDING_RENEWAL", { isLead: false }) });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText("Your membership has lapsed")).toBeInTheDocument();
      expect(screen.getByText(/Once it's confirmed and paid, your membership is restored/)).toBeInTheDocument();
      expect(screen.queryByText(/stays active/)).not.toBeInTheDocument();
    });

    it("does not say the membership stays active while the background check is re-confirmed", async () => {
      setSession({ id: 1 });
      mockFetchJson({ "/api/membership": lapsed("RENEWAL_PENDING_BG") });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText(/Paying restores your membership/)).toBeInTheDocument();
      expect(screen.queryByText(/stays active/)).not.toBeInTheDocument();
    });

    it("does not say the membership stays active at the signing step", async () => {
      setSession({ id: 1 });
      mockFetchJson({ "/api/membership": lapsed("PENDING_EXTERNAL_ACTION") });
      renderWithProviders(<MembershipPage />);

      expect(await screen.findByText(/paying restores your membership/)).toBeInTheDocument();
      expect(screen.queryByText(/stays active/)).not.toBeInTheDocument();
    });
  });

  it("still tells an active household's lead it stays active during the renewal", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ membershipStatus: "ACTIVE", process: { id: 1, kind: "RENEWAL", status: "PENDING_RENEWAL" } }) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Time to renew")).toBeInTheDocument();
    expect(screen.getByText(/still an active member/)).toBeInTheDocument();
  });

  describe("the read after a save that returned no state", () => {
    const intake = { process: { id: 1, kind: "INITIAL", status: "INTAKE" } };
    const household = { name: null, emergencyContactName: "From server", emergencyContactPhone: null, emergencyContactEmail: null };
    const secondaryParent = { id: 7, name: "Sam Second", email: null, dob: null, over25: true, allergies: null };
    const saved = state({ ...intake, household, secondaryParent });

    type Read = [ok: boolean, body: unknown, status?: number] | "offline";
    /** Every save answers no state and leaves reads of /api/membership answering `afterSave`; `answer` changes that. "offline" throws.
     *  The Key Volunteer panel's status read answers nothing owed. */
    function mockReads(loaded: unknown, afterSave: Read) {
      let current: Read = [true, loaded];
      const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        void init;
        if (String(input).includes("/key-volunteer")) return { ok: true, status: 200, ...jsonBody({ owesSignature: false }) } as Response;
        if (String(input).includes("/intake")) {
          current = afterSave;
          return { ok: true, status: 200, ...jsonBody({ state: null, rejections: [] }) } as Response;
        }
        if (current === "offline") throw new TypeError("Failed to fetch");
        const [ok, body, status = ok ? 200 : 403] = current;
        return { ok, status, ...jsonBody(body) } as Response;
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      return { fetchMock, answer: (read: Read) => { current = read; } };
    }
    /** Long enough for every retry of a failing read, the save's own and the page load's. */
    const outlastRetries = () => act(() => jest.advanceTimersByTimeAsync(60_000));
    const emName = () => screen.getByLabelText(/Emergency contact name/) as HTMLInputElement;
    const intakeCalls = (mock: ReturnType<typeof mockReads>) => mock.fetchMock.mock.calls.filter(([url]) => String(url).includes("/intake"));
    const reloadWarning = /Reload the page before saving again/;

    afterEach(() => jest.useRealTimers());

    it("retries a failed read, so a second save updates the saved people", async () => {
      setSession({ id: 1 });
      const mock = mockReads(state(intake), "offline");
      renderWithProviders(<MembershipPage />);
      await screen.findByText("Your household");
      jest.useFakeTimers();

      fireEvent.change(emName(), { target: { value: "Aunt Jo" } });
      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      await act(() => jest.advanceTimersByTimeAsync(1000));
      expect(emName().value).toBe("Aunt Jo");
      mock.answer([true, saved]);
      await act(() => jest.advanceTimersByTimeAsync(2000));
      await waitFor(() => expect(emName().value).toBe("From server"));
      expect(screen.queryByText(reloadWarning)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      await waitFor(() => expect(intakeCalls(mock)).toHaveLength(2));
      expect(JSON.parse(String(intakeCalls(mock)[1][1]?.body)).secondaryParent).toMatchObject({ id: 7, name: "Sam Second" });
    });

    it("asks for a reload, keeps the input and stops reading when every read fails", async () => {
      setSession({ id: 1 });
      const mock = mockReads(state(intake), [false, { error: "down" }, 503]);
      renderWithProviders(<MembershipPage />);
      await screen.findByText("Your household");
      jest.useFakeTimers();

      fireEvent.change(emName(), { target: { value: "Aunt Jo" } });
      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      await outlastRetries();
      expect(screen.getByText(reloadWarning)).toBeInTheDocument();
      expect(emName().value).toBe("Aunt Jo");
      const calls = mock.fetchMock.mock.calls.length;
      await outlastRetries();
      expect(mock.fetchMock.mock.calls.length).toBe(calls);
    });

    it("locks Save and Submit until a successful read hydrates the form, once every read fails", async () => {
      setSession({ id: 1 });
      const mock = mockReads(state(intake), [false, { error: "down" }, 503]);
      renderWithProviders(<MembershipPage />);
      await screen.findByText("Your household");
      jest.useFakeTimers();

      fireEvent.change(emName(), { target: { value: "Aunt Jo" } });
      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      await outlastRetries();
      expect(screen.getByText(reloadWarning)).toBeInTheDocument();
      const saveButton = screen.getByRole("button", { name: "Save progress" });
      const submitButton = screen.getByRole("button", { name: "Submit & continue" });
      expect(saveButton).toBeDisabled();
      expect(submitButton).toBeDisabled();
      fireEvent.click(saveButton);
      fireEvent.click(submitButton);
      await outlastRetries();
      expect(intakeCalls(mock)).toHaveLength(1);
      expect(emName().value).toBe("Aunt Jo");

      mock.answer([true, saved]);
      invalidateLoads();
      await waitFor(() => expect(emName().value).toBe("From server"));
      expect(saveButton).toBeEnabled();
      expect(submitButton).toBeEnabled();
      expect(screen.queryByText(reloadWarning)).not.toBeInTheDocument();

      fireEvent.click(saveButton);
      await waitFor(() => expect(intakeCalls(mock)).toHaveLength(2));
      expect(JSON.parse(String(intakeCalls(mock)[1][1]?.body)).secondaryParent).toMatchObject({ id: 7, name: "Sam Second" });
    });

    it("keeps unsaved input on a later reload when that read fails", async () => {
      setSession({ id: 1 });
      const mock = mockReads(state(intake), [false, { error: "denied" }]);
      renderWithProviders(<MembershipPage />);
      await screen.findByText("Your household");

      fireEvent.change(emName(), { target: { value: "Aunt Jo" } });
      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      expect(await screen.findByText("Progress saved.")).toBeInTheDocument();

      fireEvent.change(emName(), { target: { value: "Uncle Bo" } });
      mock.answer([true, saved]);
      invalidateLoads();
      await settleAfter("/api/membership");
      expect(emName().value).toBe("Uncle Bo");
      expect(screen.getByRole("button", { name: "Save progress" })).toBeDisabled();
    });

    describe("once the save is locked", () => {
      const complete = state({
        ...intake,
        household: { name: null, emergencyContactName: "From server", emergencyContactPhone: "512-555-1234", emergencyContactEmail: null, line1: "1 Treehouse Ln", line2: null, city: "Austin", state: "TX", postalCode: "78701" },
        primaryParent: { id: 1, name: "Pat Parent", email: "pat@example.com", dob: "1980-01-01", allergies: null },
      });
      /** True when the unsaved-changes guard would block a reload. */
      const reloadBlocked = () => {
        const e = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      };
      const panel = () => {
        const props = jest.mocked(IntakePanel).mock.lastCall?.[0];
        if (!props) throw new Error("IntakePanel has not rendered");
        return props;
      };

      async function lockAfterSave() {
        setSession({ id: 1 });
        const mock = mockReads(complete, [false, { error: "down" }, 503]);
        renderWithProviders(<UnsavedChangesProvider><MembershipPage /></UnsavedChangesProvider>);
        await screen.findByText("Your household");
        jest.useFakeTimers();

        fireEvent.change(emName(), { target: { value: "Aunt Jo" } });
        fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
        await outlastRetries();
        expect(screen.getByText(reloadWarning)).toBeInTheDocument();
        return mock;
      }

      it("lets the reload it asks for through, while the form still holds the saved input", async () => {
        await lockAfterSave();
        expect(emName().value).toBe("Aunt Jo");
        expect(reloadBlocked()).toBe(false);
      });

      it("guards a reload again once the user edits", async () => {
        await lockAfterSave();
        fireEvent.change(emName(), { target: { value: "Uncle Bo" } });
        expect(reloadBlocked()).toBe(true);
      });

      it("keeps a nameless child guarded, and in the form once a read succeeds", async () => {
        setSession({ id: 1 });
        const mock = mockReads(complete, [false, { error: "down" }, 503]);
        renderWithProviders(<UnsavedChangesProvider><MembershipPage /></UnsavedChangesProvider>);
        await screen.findByText("Your household");
        jest.useFakeTimers();
        fireEvent.click(screen.getByRole("button", { name: "+ Add child" }));
        fireEvent.change(screen.getAllByLabelText("Date of birth")[1], { target: { value: "2016-02-02" } });
        fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
        await outlastRetries();
        expect(screen.getByText(reloadWarning)).toBeInTheDocument();
        expect(reloadBlocked()).toBe(true);

        mock.answer([true, saved]);
        invalidateLoads();
        await waitFor(() => expect(screen.queryByText(reloadWarning)).not.toBeInTheDocument());
        expect(screen.getByDisplayValue("2016-02-02")).toBeInTheDocument();
      });

      it("sends no request when save or submit is called", async () => {
        const mock = await lockAfterSave();
        const calls = mock.fetchMock.mock.calls.length;
        await act(async () => { panel().onSave(); });
        await act(async () => { panel().onSubmit(); });
        await outlastRetries();
        expect(mock.fetchMock.mock.calls.length).toBe(calls);
      });
    });

    it("fills in the saved people's ids, so a second save updates them", async () => {
      setSession({ id: 1 });
      const mock = mockReads(state(intake), [true, saved]);
      renderWithProviders(<MembershipPage />);
      await screen.findByText("Your household");

      fireEvent.change(emName(), { target: { value: "Aunt Jo" } });
      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      await waitFor(() => expect(emName().value).toBe("From server"));

      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));
      await waitFor(() => expect(mock.fetchMock.mock.calls.filter(([url]) => String(url).includes("/intake"))).toHaveLength(2));
      const [, second] = mock.fetchMock.mock.calls.filter(([url]) => String(url).includes("/intake"));
      expect(JSON.parse(String(second[1]?.body)).secondaryParent).toMatchObject({ id: 7, name: "Sam Second" });
    });
  });

  it("keeps the loader, never the become-a-member card, while a network failure is retried", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async () => { throw new Error("boom"); });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText("Become a Treehouse Member")).not.toBeInTheDocument();
  });

  // ── Return from Zoho signing (?signed=1 / ?declined=1) ──────────────────────
  it("shows a decline message on ?declined=1 without contacting the sync endpoint", async () => {
    setSession({ id: 1 });
    window.history.pushState({}, "", "/membership?declined=1");
    const fetchMock = mockFetchJson({ "/api/membership": state({}) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("You declined the agreement. You can restart signing when you're ready.")).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("contract/sync"))).toBe(false);
  });

  it("syncs the contract and confirms the signature on ?signed=1", async () => {
    setSession({ id: 1 });
    window.history.pushState({}, "", "/membership?signed=1");
    mockFetchJson({
      "/api/membership/contract/sync": { status: { contractSigned: true } },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: true, contractStarted: true, checkStarted: false, bgCleared: false, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Thanks — your signature was received." })));
    expect(window.location.search).toBe("");
  });

  it("warns the person who owes an individual agreement that it is unsigned, until they return having signed it", async () => {
    setSession({ id: 2 });
    let signed = false;
    mockFetchJson({
      "/api/membership/contract/sync": () => { signed = true; return { status: { contractSigned: true } }; },
      "/api/membership": () => state({
        isLead: false, hasHousehold: true, membershipStatus: "ACTIVE",
        personAgreement: signed ? null : { id: 41, started: true, membershipYear: 2026 },
      }),
    });
    const warning = /individual membership agreement is unsigned/;
    const beforeSigning = renderWithProviders(<MembershipPage />);
    expect(await screen.findByText(warning)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Resume signing →" })).toBeInTheDocument();
    beforeSigning.unmount();

    window.history.pushState({}, "", "/membership?signed=1");
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("You're a Treehouse Member 🎉", { exact: false })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(warning)).not.toBeInTheDocument());
    expect(signed).toBe(true);
  });

  it("shows a finalizing message when the sync response doesn't confirm signing yet", async () => {
    setSession({ id: 1 });
    window.history.pushState({}, "", "/membership?signed=1");
    mockFetchJson({
      "/api/membership/contract/sync": { status: { contractSigned: false } },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: true, checkStarted: false, bgCleared: false, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Signature received — finalizing.") })));
  });

  it("falls back to a finalizing message when the sync request itself errors", async () => {
    setSession({ id: 1 });
    window.history.pushState({}, "", "/membership?signed=1");
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("contract/sync")) throw new Error("network down");
      return {
        ok: true,
        ...jsonBody(state({
          process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
          external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null },
        })),
      } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("Signature received — finalizing.") })));
  });

  // ── PENDING_PAYMENT membership fee fetch branches ──────────────────────
  it("leaves the amount out, and keeps the pay link, when the fee is unset", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 0, checkoutUrl: "https://shop.example/checkout", unavailable: null },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" } }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByRole("link", { name: /Pay here with Shopify/ })).toBeInTheDocument();
    expect(screen.queryByText(/membership fee is/)).not.toBeInTheDocument();
    expect(screen.queryByText("$0.00", { exact: false })).not.toBeInTheDocument();
  });

  it("shows why there is no pay link and still offers the scholarship request", async () => {
    setSession({ id: 1 });
    const unavailable = "Online payment at the volunteer price isn't set up yet. Please contact the Board.";
    mockFetchJson({
      "/api/membership/payment": { amountCents: 2500, checkoutUrl: null, unavailable },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" } }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText(unavailable)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Pay here with Shopify/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Request a scholarship or payment plan/ })).toBeEnabled();
  });

  it("hides the bg-check alert once cleared and shows a not-yet-available checkout link", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 9900, checkoutUrl: null },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("$99.00", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("The payment link isn't available yet. Please check back shortly.")).toBeInTheDocument();
    expect(screen.queryByText("Your background check is being reviewed", { exact: false })).not.toBeInTheDocument();
  });

  it("says the membership fee could not load, and Retry shows the fee", async () => {
    setSession({ id: 1 });
    let feeFails = true;
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/membership/payment")) {
        return feeFails
          ? { ok: false, status: 409, ...jsonBody({ error: "The membership fee isn't set yet." }) } as Response
          : { ok: true, status: 200, ...jsonBody({ amountCents: 12500, checkoutUrl: "https://shop.example/checkout" }) } as Response;
      }
      return {
        ok: true,
        status: 200,
        ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" }, external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: false, deepLinkUrl: null } })),
      } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Couldn't load your membership fee")).toBeInTheDocument();
    expect(screen.getByText("The membership fee isn't set yet.")).toBeInTheDocument();
    expect(screen.queryByText("Preparing your invoice…")).not.toBeInTheDocument();

    feeFails = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("$125.00", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load your membership fee")).not.toBeInTheDocument();
  });

  it("keeps the preparing-invoice placeholder while a network failure on the membership fee retries", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/membership/payment")) throw new Error("boom");
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Preparing your invoice…")).toBeInTheDocument();
  });

  // ── PENDING_PAYMENT payment holdoff ──────────────────────────────────────────
  const HOLDOFF_MSG = "We'll update your status here when we receive your payment — refresh this page after you finish checkout.";

  it("clicking the Shopify checkout link shows the holdoff message and persists it to sessionStorage", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("link", { name: /Pay here with Shopify/ }));

    expect(await screen.findByText(HOLDOFF_MSG)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Pay here with Shopify/ })).not.toBeInTheDocument();
    expect(sessionStorage.getItem("membership_awaiting_payment_1")).not.toBeNull();
  });

  it("restores the holdoff on a page load while still pending, then clears it (and sessionStorage) on a load after the payment settled", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    const first = renderWithProviders(<MembershipPage />);
    fireEvent.click(await screen.findByRole("link", { name: /Pay here with Shopify/ }));
    await screen.findByText(HOLDOFF_MSG);
    first.unmount();

    // Next page load, payment still pending: the sessionStorage record restores
    // the message instead of flashing the pay button back.
    const second = renderWithProviders(<MembershipPage />);
    expect(await screen.findByText(HOLDOFF_MSG)).toBeInTheDocument();
    second.unmount();

    // The orders/paid webhook settles the payment server-side; the next page
    // load renders the real (paid) state and drops the sessionStorage record.
    // A page load reads afresh, even inside the load cache's dedupe window.
    invalidateLoads();
    mockFetchJson({
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_BG_CLEARANCE" } }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText("Payment received", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(HOLDOFF_MSG)).not.toBeInTheDocument();
    await waitFor(() => expect(sessionStorage.getItem("membership_awaiting_payment_1")).toBeNull());
  });

  it("the 'Show the payment button again' escape hatch restores the pay button without waiting", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" } }),
    });
    renderWithProviders(<MembershipPage />);
    fireEvent.click(await screen.findByRole("link", { name: /Pay here with Shopify/ }));
    await screen.findByText(HOLDOFF_MSG);

    fireEvent.click(screen.getByText("Show the payment button again"));

    expect(await screen.findByRole("link", { name: /Pay here with Shopify/ })).toBeInTheDocument();
    expect(sessionStorage.getItem("membership_awaiting_payment_1")).toBeNull();
  });

  it("never shows the payment holdoff for the local mock payment path", async () => {
    setSession({ id: 1 });
    setCheckinEnv("local");
    mockFetchJson({
      "/api/membership/payment": { amountCents: 9900, checkoutUrl: null },
      "/api/dev/shopify/orders-paid": {},
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("button", { name: /Pay now \(local mock\)/ }));

    await waitFor(() => expect(screen.getByText("Payment mocked (local) — updating status.")).toBeInTheDocument());
    expect(screen.queryByText(HOLDOFF_MSG)).not.toBeInTheDocument();
    expect(sessionStorage.getItem("membership_awaiting_payment_1")).toBeNull();
  });

  // ── PENDING_EXTERNAL_ACTION branches ─────────────────────────────────────────
  it("shows the resume-signing label and an in-progress background check", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: true, checkStarted: true, bgCleared: false, deepLinkUrl: "https://averity.example/consent" },
      }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByRole("button", { name: "Resume signing →" })).toBeInTheDocument();
    expect(screen.getByText(/Background check started — we/)).toBeInTheDocument();
  });

  it("points to the Background checks panel while no lead's check is started, and refreshes status on demand", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText(/mark it\s+started in the Background checks panel/);

    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.filter(([u]) => u === "/api/membership").length).toBeGreaterThan(1),
    );
  });

  it("shows a fallback message when signing succeeds without a URL", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/contract/sign": {},
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
        external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Sign & start your background check", { exact: false });

    fireEvent.click(screen.getByRole("button", { name: /Sign your membership agreement/ }));

    expect(await screen.findByText("Couldn't open the signing form. Please try again.")).toBeInTheDocument();
  });

  it("reloads the application when signing is refused, so a signature found at Zoho shows", async () => {
    setSession({ id: 1 });
    const pending = state({
      process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
      external: { contractSigned: false, contractStarted: true, checkStarted: false, bgCleared: false, deepLinkUrl: null },
    });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) =>
      (String(input).includes("/contract/sign")
        ? { ok: false, status: 409, ...jsonBody({ error: "This agreement has already been signed." }) }
        : { ok: true, status: 200, ...jsonBody(pending) }) as Response);
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Sign & start your background check", { exact: false });
    const stateLoads = () => fetchMock.mock.calls.filter(([url]) => String(url) === "/api/membership").length;
    const before = stateLoads();

    fireEvent.click(screen.getByRole("button", { name: /Resume signing/ }));

    expect(await screen.findByText("This agreement has already been signed.")).toBeInTheDocument();
    await waitFor(() => expect(stateLoads()).toBe(before + 1));
  });

  it("shows the server's error when signing fails", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("contract/sign")) return { ok: false, ...jsonBody(({ error: "Signing closed" })) } as Response;
      return {
        ok: true,
        ...jsonBody(state({
          process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
          external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null },
        })),
      } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Sign & start your background check", { exact: false });

    fireEvent.click(screen.getByRole("button", { name: /Sign your membership agreement/ }));

    expect(await screen.findByText("Signing closed")).toBeInTheDocument();
  });

  it("shows a network error when starting to sign throws", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("contract/sign")) throw new Error("down");
      return {
        ok: true,
        ...jsonBody(state({
          process: { id: 1, kind: "INITIAL", status: "PENDING_EXTERNAL_ACTION" },
          external: { contractSigned: false, contractStarted: false, checkStarted: false, bgCleared: false, deepLinkUrl: null },
        })),
      } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Sign & start your background check", { exact: false });

    fireEvent.click(screen.getByRole("button", { name: /Sign your membership agreement/ }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: NETWORK_FAILURE_TEXT, autoClose: false })));
  });

  // ── startApplication failures ─────────────────────────────────────────────
  it("shows a server error when starting an application fails", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return { ok: false, ...jsonBody(({ error: "Applications are closed" })) } as Response;
      return { ok: true, ...jsonBody(state({})) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Start application" }));

    expect(await screen.findByText("Applications are closed")).toBeInTheDocument();
  });

  it("shows a network error when starting an application throws", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") throw new Error("down");
      return { ok: true, ...jsonBody(state({})) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Start application" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: NETWORK_FAILURE_TEXT, autoClose: false })));
  });

  // ── save() failures + warnings branches ──────────────────────────────────
  it("shows the server error when saving progress fails", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/membership/intake") && init?.method === "PATCH") {
        return { ok: false, ...jsonBody(({ error: "constraint violated" })) } as Response;
      }
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    expect(await screen.findByText("constraint violated")).toBeInTheDocument();
  });

  it("reports the save and refetches when the save returns no state", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/membership/intake") && init?.method === "PATCH") {
        return { ok: true, ...jsonBody(({ state: null, rejections: [] })) } as Response;
      }
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");
    const reads = () => fetchMock.mock.calls.filter(([u]) => u === "/api/membership").length;
    const readsBeforeSave = reads();

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    expect(await screen.findByText("Progress saved.")).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBeGreaterThan(readsBeforeSave));
  });

  it("shows a network error when saving progress throws", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/membership/intake") && init?.method === "PATCH") throw new Error("down");
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: NETWORK_FAILURE_TEXT, autoClose: false })));
  });

  it("surfaces save warnings for parts of the update the server rejected", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/intake": { state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }), rejections: [{ message: "Second guardian limit reached." }] },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    expect(await screen.findByText("Second guardian limit reached.")).toBeInTheDocument();
    expect(screen.getByText("Saved — with a couple of things to know")).toBeInTheDocument();
  });

  it("warns the lead and asks for a new emergency contact when a save flags theirs", async () => {
    setSession({ id: 1 });
    const message = "Your emergency contact is now a household member, so your household has no valid emergency contact. Please add one.";
    mockFetchJson({
      "/api/membership/intake": {
        state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
        rejections: [],
        warning: { code: "EMERGENCY_CONTACT_CONFLICT", householdId: 3, conflictedContactIds: [31], hasValidContact: false, message },
      },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    expect(await screen.findByText(`⚠️ ${message}`)).toBeInTheDocument();
    expect(screen.getAllByText("Add an emergency contact who isn't in your household.")).toHaveLength(2);
  });

  it("warns without asking for a new contact when the household keeps a valid one", async () => {
    setSession({ id: 1 });
    const message = "An emergency contact is now also a household member and was marked invalid. Please review your emergency contacts.";
    mockFetchJson({
      "/api/membership/intake": {
        state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
        rejections: [],
        warning: { code: "EMERGENCY_CONTACT_CONFLICT", householdId: 3, conflictedContactIds: [32], hasValidContact: true, message },
      },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    expect(await screen.findByText(`⚠️ ${message}`)).toBeInTheDocument();
    expect(screen.queryByText("Add an emergency contact who isn't in your household.")).not.toBeInTheDocument();
  });

  it("clears warnings when a save response omits rejections", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership/intake": { state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    expect(await screen.findByText("Progress saved.")).toBeInTheDocument();
    expect(screen.queryByText("Saved — with a couple of things to know")).not.toBeInTheDocument();
  });

  // ── submit() validation + failure branches ───────────────────────────────
  it("blocks submit and highlights every missing required field", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({ "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

    expect(await screen.findByText("Please complete the highlighted fields.")).toBeInTheDocument();
    expect(screen.getByText("Home address is required.")).toBeInTheDocument();
    expect(screen.getByText("City is required.")).toBeInTheDocument();
    expect(screen.getByText("State is required.")).toBeInTheDocument();
    expect(screen.getByText("ZIP is required.")).toBeInTheDocument();
    expect(screen.getByText("Emergency contact name is required.")).toBeInTheDocument();
    expect(screen.getByText("Emergency contact phone is required.")).toBeInTheDocument();
    expect(screen.getByText("Your name is required.")).toBeInTheDocument();
    expect(screen.getByText('Enter a date of birth, or tick "Individual is over 25".')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/api/membership/intake"))).toBe(false);
  });

  it("blocks submit for an invalid emergency-contact email format", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Emergency contact email (optional)"), { target: { value: "not-an-email" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

    expect(await screen.findByText("That email address doesn't look right.")).toBeInTheDocument();
  });

  it("clears a field's error as soon as the user edits it", async () => {
    setSession({ id: 1 });
    mockFetchJson({ "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));
    expect(await screen.findByText("Home address is required.")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });

    expect(screen.queryByText("Home address is required.")).not.toBeInTheDocument();
  });

  it("stops submit and reports the error when the save step fails", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/membership/intake") && init?.method === "PATCH") {
        return { ok: false, ...jsonBody(({ error: "Save failed" })) } as Response;
      }
      if (url.includes("/api/membership/intake/submit")) return { ok: true, ...jsonBody(({ state: state({}) })) } as Response;
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByLabelText("City", { exact: false }), { target: { value: "Austin" } });
    fireEvent.change(screen.getByLabelText("State", { exact: false }), { target: { value: "TX" } });
    fireEvent.change(screen.getByLabelText("ZIP", { exact: false }), { target: { value: "78701" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

    expect(await screen.findByText("Save failed")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/api/membership/intake/submit"))).toBe(false);
  });

  it("maps server-flagged fields to inputs when the final submit step fails", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/membership/intake/submit")) {
        return { ok: false, ...jsonBody(({ error: "Needs fixes", fields: ["address", "primaryName", "emergencyContact"] })) } as Response;
      }
      if (url.includes("/api/membership/intake") && init?.method === "PATCH") {
        // rejections omitted — exercises the `saveData.rejections ?? []` fallback
        return { ok: true, ...jsonBody(({ state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }) })) } as Response;
      }
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByLabelText("City", { exact: false }), { target: { value: "Austin" } });
    fireEvent.change(screen.getByLabelText("State", { exact: false }), { target: { value: "TX" } });
    fireEvent.change(screen.getByLabelText("ZIP", { exact: false }), { target: { value: "78701" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

    expect(await screen.findByText("Needs fixes")).toBeInTheDocument();
    expect(screen.getByText("Home address is required.")).toBeInTheDocument();
    expect(screen.getByText("Your name is required.")).toBeInTheDocument();
    expect(screen.getAllByText("Add an emergency contact who isn't in your household.").length).toBe(2);
  });

  it("shows a network error when submit throws", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/membership/intake") && init?.method === "PATCH") throw new Error("down");
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByLabelText("City", { exact: false }), { target: { value: "Austin" } });
    fireEvent.change(screen.getByLabelText("State", { exact: false }), { target: { value: "TX" } });
    fireEvent.change(screen.getByLabelText("ZIP", { exact: false }), { target: { value: "78701" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });
    fireEvent.click(screen.getByLabelText("Individual is over 25"));

    fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: NETWORK_FAILURE_TEXT, autoClose: false })));
  });

  // ── renew() failures ──────────────────────────────────────────────────────
  it("shows a server error when renewal fails", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/membership/renew")) return { ok: false, ...jsonBody(({ error: "Renewal window closed" })) } as Response;
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "RENEWAL", status: "PENDING_RENEWAL" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Time to renew");

    fireEvent.click(screen.getByRole("button", { name: "Renew now" }));

    expect(await screen.findByText("Renewal window closed")).toBeInTheDocument();
  });

  it("shows a network error when renewal throws", async () => {
    setSession({ id: 1 });
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("/api/membership/renew")) throw new Error("down");
      return { ok: true, ...jsonBody(state({ process: { id: 1, kind: "RENEWAL", status: "PENDING_RENEWAL" } })) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Time to renew");

    fireEvent.click(screen.getByRole("button", { name: "Renew now" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: NETWORK_FAILURE_TEXT, autoClose: false })));
  });

  // ── hydrate() with a prefilled secondary parent + children ───────────────
  it("hydrates prefilled secondary-parent and children data", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "INTAKE" },
        household: { name: null, emergencyContactName: "Aunt Jo", emergencyContactPhone: "512-555-1234", emergencyContactEmail: null, line1: "1 Treehouse Ln", line2: null, city: "Austin", state: "TX", postalCode: "78701" },
        primaryParent: { id: 1, name: "Pat Parent", email: "pat@example.com", dob: "1980-01-01", allergies: null },
        // Sam has every field null except name/id — exercises the `sec.x ?? ""`
        // fallback side of hydrate() (the "fills every second parent / guardian
        // field" test below covers the truthy side).
        secondaryParent: { id: 9, name: "Sam Secondary", email: null, dob: null, allergies: null },
        children: [
          { id: 5, name: "Kid A", email: null, dob: "2015-01-01", allergies: "peanuts" },
          // Kid B has every field null except id — exercises the `c.x ?? ""`
          // fallback side of the children map (name/dob/allergies; Kid A above
          // already covers email's fallback).
          { id: 6, name: null, email: "kidb@example.com", dob: null, allergies: null },
        ],
      }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    expect(screen.getByLabelText("Add a second parent / guardian")).toBeChecked();
    expect(screen.getAllByLabelText("Full name", { exact: false })[1]).toHaveValue("Sam Secondary");
    expect(screen.getByDisplayValue("Kid A")).toBeInTheDocument();
    expect(screen.getByText("Child 2")).toBeInTheDocument();
    expect(screen.queryByText("No children added yet.")).not.toBeInTheDocument();
  });

  // Renders the intake step and exposes the body of the PATCH a "Save progress"
  // sends. The payload is the only place to read the filled form back: save()
  // re-hydrates every field from the response, which carries an empty household.
  async function renderIntakeStep() {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership/intake": { state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }), rejections: [] },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    const savedPayload = async () => {
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith("/api/membership/intake", expect.objectContaining({ method: "PATCH" })),
      );
      const call = fetchMock.mock.calls.find(([u, init]) => u === "/api/membership/intake" && (init as RequestInit)?.method === "PATCH")!;
      return JSON.parse((call[1] as RequestInit).body as string);
    };
    return { savedPayload };
  }

  // ── Every intake onChange handler + addChild/updateChild/removeChild, one
  //    form section per test ─────────────────────────────────────────────────
  it("fills every household and primary-parent intake field and saves them", async () => {
    const { savedPayload } = await renderIntakeStep();

    fireEvent.change(screen.getByPlaceholderText("123 Main St"), { target: { value: "1 Treehouse Ln" } });
    fireEvent.change(screen.getByPlaceholderText("Apt 4B"), { target: { value: "Unit 2" } });
    fireEvent.change(screen.getByLabelText("City", { exact: false }), { target: { value: "Austin" } });
    fireEvent.change(screen.getByLabelText("State", { exact: false }), { target: { value: "TX" } });
    fireEvent.change(screen.getByPlaceholderText("78701"), { target: { value: "78701" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact name/), { target: { value: "Aunt Jo" } });
    fireEvent.change(screen.getByLabelText(/Emergency contact phone/), { target: { value: "512-555-1234" } });
    fireEvent.change(screen.getByLabelText("Emergency contact email (optional)"), { target: { value: "jo@example.com" } });
    fireEvent.change(screen.getByLabelText("Full name", { exact: false }), { target: { value: "Pat Parent" } });
    fireEvent.change(screen.getByLabelText("Date of birth"), { target: { value: "1980-01-01" } });
    fireEvent.change(screen.getByLabelText("Allergies (optional)"), { target: { value: "none" } });

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    const body = await savedPayload();
    expect(body.household).toMatchObject({
      line1: "1 Treehouse Ln", line2: "Unit 2", city: "Austin", state: "TX", postalCode: "78701",
      emergencyContactName: "Aunt Jo", emergencyContactPhone: "512-555-1234", emergencyContactEmail: "jo@example.com",
    });
    expect(body.primaryParent).toMatchObject({ name: "Pat Parent", dob: "1980-01-01", allergies: "none" });
    expect(body.secondaryParent).toBeNull();
  });

  it("fills every second parent / guardian field and saves them", async () => {
    const { savedPayload } = await renderIntakeStep();

    fireEvent.click(screen.getByLabelText("Add a second parent / guardian"));
    fireEvent.change(screen.getAllByLabelText("Full name", { exact: false })[1], { target: { value: "Sam Secondary" } });
    fireEvent.change(screen.getByLabelText("Email (optional)"), { target: { value: "sam@example.com" } });
    fireEvent.change(screen.getAllByLabelText("Date of birth")[1], { target: { value: "1982-02-02" } });
    fireEvent.change(screen.getAllByLabelText("Allergies (optional)")[1], { target: { value: "peanuts" } });

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    const body = await savedPayload();
    expect(body.secondaryParent).toMatchObject({ name: "Sam Secondary", email: "sam@example.com", dob: "1982-02-02", allergies: "peanuts" });
  });

  it("adds and removes children, saving only the ones left", async () => {
    const { savedPayload } = await renderIntakeStep();

    fireEvent.click(screen.getByRole("button", { name: "+ Add child" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add child" }));
    expect(screen.getByText("Child 1")).toBeInTheDocument();
    expect(screen.getByText("Child 2")).toBeInTheDocument();

    fireEvent.change(screen.getAllByLabelText("Full name", { exact: false })[1], { target: { value: "Kid One" } });
    fireEvent.change(screen.getAllByLabelText("Date of birth")[1], { target: { value: "2015-01-01" } });
    fireEvent.change(screen.getAllByLabelText("Email (optional)")[0], { target: { value: "kid1@example.com" } });
    fireEvent.change(screen.getAllByLabelText("Allergies (optional)")[1], { target: { value: "bees" } });
    fireEvent.change(screen.getAllByLabelText("Full name", { exact: false })[2], { target: { value: "Kid Two" } });

    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[1]);
    expect(screen.queryByText("Child 2")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    const body = await savedPayload();
    expect(body.children).toHaveLength(1);
    expect(body.children[0]).toMatchObject({ name: "Kid One", dob: "2015-01-01", email: "kid1@example.com", allergies: "bees" });
  });

  describe("people with details but no name", () => {
    const intake = { process: { id: 1, kind: "INITIAL", status: "INTAKE" } };
    const kid = { id: 5, name: "Kid A", email: "kid@example.com", dob: "2015-01-01", allergies: null };
    const rejection = "Anyone listed without a name wasn't saved.";
    const reloadBlocked = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };

    async function renderWithNamelessChild(savedState: unknown) {
      setSession({ id: 1 });
      const fetchMock = mockFetchJson({
        "/api/membership/intake": { state: savedState, rejections: [{ message: rejection }] },
        "/api/membership": state(intake),
      });
      renderWithProviders(<UnsavedChangesProvider><MembershipPage /></UnsavedChangesProvider>);
      await screen.findByText("Your household");
      fireEvent.click(screen.getByRole("button", { name: "+ Add child" }));
      fireEvent.change(screen.getAllByLabelText("Date of birth")[1], { target: { value: "2016-02-02" } });
      return fetchMock;
    }

    it("keeps a rejected new child in the form after Save progress, as an unsaved change", async () => {
      const fetchMock = await renderWithNamelessChild(state({ ...intake, children: [kid] }));
      fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

      expect(await screen.findByText(rejection)).toBeInTheDocument();
      expect(screen.getByDisplayValue("Kid A")).toBeInTheDocument();
      expect(screen.getByText("Child 2")).toBeInTheDocument();
      expect(screen.getByDisplayValue("2016-02-02")).toBeInTheDocument();
      expect(reloadBlocked()).toBe(true);
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/intake"));
      expect(JSON.parse(String((call?.[1] as RequestInit).body)).children).toEqual([expect.objectContaining({ name: "", dob: "2016-02-02" })]);
    });

    it("stops Submit until the child has a name", async () => {
      const fetchMock = await renderWithNamelessChild(state(intake));
      fireEvent.click(screen.getByRole("button", { name: "Submit & continue" }));

      expect(await screen.findByText("Enter a name for each child.")).toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/intake"))).toBe(false);

      fireEvent.change(screen.getAllByLabelText("Full name", { exact: false })[1], { target: { value: "Kid" } });
      expect(screen.queryByText("Enter a name for each child.")).not.toBeInTheDocument();
    });

    it("makes the email read-only for a saved guardian and child, and leaves a new child's editable", async () => {
      setSession({ id: 1 });
      const secondaryParent = { id: 7, name: "Sam Second", email: "sam@example.com", dob: null, over25: true, allergies: null };
      mockFetchJson({ "/api/membership": state({ ...intake, secondaryParent, children: [kid] }) });
      renderWithProviders(<MembershipPage />);
      await screen.findByText("Your household");
      fireEvent.click(screen.getByRole("button", { name: "+ Add child" }));

      const [guardian, saved, added] = screen.getAllByLabelText("Email (optional)");
      expect(guardian).toHaveValue("sam@example.com");
      expect(guardian).toHaveAttribute("readonly");
      expect(saved).toHaveValue("kid@example.com");
      expect(saved).toHaveAttribute("readonly");
      expect(added).not.toHaveAttribute("readonly");
      expect(screen.getAllByText("To change this email, go to My Household.")).toHaveLength(2);
    });
  });

  it("leaves the Home link's navigation unblocked", async () => {
    await renderIntakeStep();

    // onNavigate on the Home link — no UnsavedChangesProvider is mounted in this
    // harness, so confirmNav() is the always-true no-op and preventDefault is skipped.
    const home = screen.getByRole("link", { name: "← Home" });
    expect(fireEvent.click(home)).toBe(true);
  });

  it("omits blank secondary-parent and child fields from the saved payload", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({
      "/api/membership/intake": { state: state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }), rejections: [] },
      "/api/membership": state({ process: { id: 1, kind: "INITIAL", status: "INTAKE" } }),
    });
    renderWithProviders(<MembershipPage />);
    await screen.findByText("Your household");

    // Only the secondary parent's name and a child's name are filled — leaves
    // email/dob/allergies blank on both, exercising the `|| undefined`/`|| null`
    // fallback side of buildPayload() (the "fills every second parent /
    // guardian field" and "adds and removes children" tests above cover the
    // truthy side).
    fireEvent.click(screen.getByLabelText("Add a second parent / guardian"));
    fireEvent.change(screen.getAllByLabelText("Full name", { exact: false })[1], { target: { value: "Sam Secondary" } });

    fireEvent.click(screen.getByRole("button", { name: "+ Add child" }));
    fireEvent.change(screen.getAllByLabelText("Full name", { exact: false })[2], { target: { value: "Kid One" } });

    fireEvent.click(screen.getByRole("button", { name: "Save progress" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/intake", expect.objectContaining({ method: "PATCH" })),
    );
    const call = fetchMock.mock.calls.find(([u, init]) => u === "/api/membership/intake" && (init as RequestInit)?.method === "PATCH")!;
    const body = JSON.parse((call[1] as RequestInit).body as string);
    expect(body.secondaryParent.email).toBeUndefined();
    expect(body.secondaryParent.dob).toBeNull();
    expect(body.secondaryParent.allergies).toBeNull();
    expect(body.children[0].email).toBeNull();
    expect(body.children[0].dob).toBeNull();
    expect(body.children[0].allergies).toBeNull();
  });
});

describe("payment holdoff visibility refetch", () => {
  it("refetches state when the tab becomes visible while awaiting payment", async () => {
    setSession({ id: 1 });
    sessionStorage.setItem("membership_awaiting_payment_1", String(Date.now()));
    const fetchMock = mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT" },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);
    expect(await screen.findByText(/update your status here when we receive your payment/i)).toBeInTheDocument();

    const stateCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/membership").length;
    const before = stateCalls();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(stateCalls()).toBeGreaterThan(before));
  });
});

describe("scholarship / payment-plan request", () => {
  const pendingPayment = (extra: Record<string, unknown> = {}) => ({
    "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
    "/api/membership": state({
      process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT", ...extra },
      external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
    }),
  });

  it("asks for confirmation before sending — cancel fires nothing", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson(pendingPayment());
    renderWithProviders(<MembershipPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Request a scholarship or payment plan/ }));
    expect(await screen.findByText(/This sends your request to the board/)).toBeInTheDocument();
    const requestCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes("request-payment-plan")).length;
    expect(requestCalls()).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(requestCalls()).toBe(0);
    expect(screen.getByRole("button", { name: /Request a scholarship or payment plan/ })).toBeInTheDocument();
  });

  it("confirm sends the request and swaps the button for the received state", async () => {
    setSession({ id: 1 });
    const fetchMock = mockFetchJson({ ...pendingPayment(), "/api/membership/request-payment-plan": { ok: true } });
    renderWithProviders(<MembershipPage />);
    fireEvent.click(await screen.findByRole("button", { name: /Request a scholarship or payment plan/ }));
    // The kind is required — "Send request" is disabled until one is picked.
    expect(await screen.findByRole("button", { name: "Send request" })).toBeDisabled();
    fireEvent.click(await screen.findByRole("radio", { name: /^Payment plan$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Send request" }));
    expect(await screen.findByText(/requested — the Scholarship Review Team will follow up/)).toBeInTheDocument();
    const planCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("request-payment-plan"));
    expect(planCalls.length).toBe(1);
    expect(JSON.parse(String((planCalls[0][1] as RequestInit).body))).toEqual(
      expect.objectContaining({ kind: "PAYMENT_PLAN" }),
    );
    expect(screen.queryByRole("button", { name: /Request a scholarship or payment plan/ })).not.toBeInTheDocument();
  });

  it("clears the fee from Things to do as soon as the request is saved", async () => {
    setSession({ id: 1 });
    let requested = false;
    const pay = { key: "membership", label: "Pay your membership fee", href: "/membership" };
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership/request-payment-plan": () => { requested = true; return { ok: true }; },
      "/api/membership": () => pendingPayment({ isPaymentPlanRequested: requested })["/api/membership"],
      "/api/nav/todo-counts": () => ({ personId: 1, member: { household: requested ? [] : [pay], programs: [], programsAwaitingFinance: 0 } }),
    });
    renderWithProviders(
      <ViewerProvider viewer={viewerFromSession({ user: { id: 1 } } as Parameters<typeof viewerFromSession>[0])}>
        <TodoCard />
        <MembershipPage />
      </ViewerProvider>,
    );
    expect(await screen.findByText("Pay your membership fee")).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /Request a scholarship or payment plan/ }));
    fireEvent.click(await screen.findByRole("radio", { name: /^Payment plan$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Send request" }));

    await waitFor(() => expect(screen.queryByText("Things to do")).not.toBeInTheDocument());
  });

  it("a reload after requesting still shows the received state (server flag)", async () => {
    setSession({ id: 1 });
    mockFetchJson(pendingPayment({ isPaymentPlanRequested: true }));
    renderWithProviders(<MembershipPage />);
    expect(await screen.findByText(/requested — the Scholarship Review Team will follow up/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Request a scholarship or payment plan/ })).not.toBeInTheDocument();
  });

  it("a state refetch with isPaymentPlanRequested:false reverts the button to requestable", async () => {
    setSession({ id: 1 });
    // Piggyback on the payment-holdoff visibility refetch (already exercised
    // above) as the lever to force a second /api/membership load — the
    // PENDING_PAYMENT card has no other user-facing refresh trigger.
    sessionStorage.setItem("membership_awaiting_payment_1", String(Date.now()));
    let requested = true;
    mockFetchJson({
      "/api/membership/payment": { amountCents: 12500, checkoutUrl: "https://shop.example/checkout" },
      "/api/membership": () => state({
        process: { id: 1, kind: "INITIAL", status: "PENDING_PAYMENT", isPaymentPlanRequested: requested },
        external: { contractSigned: true, contractStarted: true, checkStarted: true, bgCleared: true, deepLinkUrl: null },
      }),
    });
    renderWithProviders(<MembershipPage />);
    expect(await screen.findByText(/requested — the Scholarship Review Team will follow up/)).toBeInTheDocument();

    requested = false;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));

    expect(await screen.findByRole("button", { name: /Request a scholarship or payment plan/ })).toBeInTheDocument();
  });
});

describe("Background checks panel", () => {
  const ownCheck = { checkStarted: false, deepLinkUrl: "https://averity.example/consent" };
  const memberState = (ownBackgroundCheck: unknown) =>
    state({ isLead: true, hasHousehold: true, membershipStatus: "ACTIVE", ownBackgroundCheck });
  const rows = [
    { personId: 2, name: "Me", state: "NEEDS_MARKING" },
    { personId: 3, name: "Adult Child", state: "NOTHING_TO_DO" },
  ];

  it("lists the caller and the household's other adults, offering the tool link only where a check needs marking", async () => {
    setSession({ id: 2 });
    mockFetchJson({ "/api/membership/check-started": { rows }, "/api/membership": memberState(ownCheck) });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByRole("heading", { name: "Background checks" })).toBeInTheDocument();
    expect(await screen.findByText("You")).toBeInTheDocument();
    expect(screen.getByText("Adult Child")).toBeInTheDocument();
    expect(screen.getByText("Nothing to do.")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /Open the background-check tool/ })).toHaveLength(1);
    expect(screen.getByRole("link", { name: /Open the background-check tool/ })).toHaveAttribute("href", "https://averity.example/consent");
    expect(screen.getByRole("button", { name: "Mark check started" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Dismiss/ })).not.toBeInTheDocument();
  });

  it("is hidden when the caller's state carries no check", async () => {
    setSession({ id: 2 });
    mockFetchJson({ "/api/membership/check-started": { rows }, "/api/membership": memberState(null) });
    renderWithProviders(<MembershipPage />);

    await screen.findByText("You're a Treehouse Member 🎉", { exact: false });
    expect(screen.queryByRole("heading", { name: "Background checks" })).not.toBeInTheDocument();
  });

  it("shows the caller's own check as marked started", async () => {
    setSession({ id: 2 });
    mockFetchJson({
      "/api/membership/check-started": { rows: [{ personId: 2, name: "Me", state: "NOTHING_TO_DO" }] },
      "/api/membership": memberState({ ...ownCheck, checkStarted: true }),
    });
    renderWithProviders(<MembershipPage />);

    expect(await screen.findByText(/Your check is marked started/)).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("marks another adult's check started once the box is ticked", async () => {
    setSession({ id: 2 });
    const fetchMock = mockFetchJson({
      "/api/membership/check-started": { rows: [{ personId: 2, name: "Me", state: "NOTHING_TO_DO" }, { personId: 3, name: "Adult Child", state: "NEEDS_MARKING" }] },
      "/api/membership": memberState(ownCheck),
    });
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("checkbox", { name: /I've started this check in the background-check tool/ }));
    fireEvent.click(screen.getByRole("button", { name: "Mark check started" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/membership/check-started", expect.objectContaining({ method: "POST", body: JSON.stringify({ personId: 3 }) })),
    );
    expect(notifications.show).not.toHaveBeenCalled();
  });

  it("shows the server's refusal in a red chip that stays open", async () => {
    setSession({ id: 2 });
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes("/api/membership/check-started")) {
        if (init?.method === "POST") return { ok: false, status: 403, ...jsonBody({ error: "Only a household lead can mark another person's check started." }) } as Response;
        return { ok: true, status: 200, ...jsonBody({ rows }) } as Response;
      }
      return { ok: true, status: 200, ...jsonBody(memberState(ownCheck)) } as Response;
    }) as unknown as typeof fetch;
    renderWithProviders(<MembershipPage />);

    fireEvent.click(await screen.findByRole("checkbox", { name: /I've started my check in the background-check tool/ }));
    fireEvent.click(screen.getByRole("button", { name: "Mark check started" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Only a household lead can mark another person's check started.", autoClose: false })),
    );
  });
});

describe("failed load", () => {
  it("shows an error with a retry, never the become-a-member card", async () => {
    setSession({ id: 1 });
    mockFetchJson({});
    renderWithProviders(<MembershipPage />);

    await settleAfter("/api/membership");
    expect(screen.queryByText("Become a Treehouse Member")).not.toBeInTheDocument();
    expect(await screen.findByText("Couldn't load your membership")).toBeInTheDocument();

    mockFetchJson({ "/api/membership": state({ membershipStatus: "ACTIVE" }) });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("You're a Treehouse Member 🎉", { exact: false })).toBeInTheDocument();
  });
});
