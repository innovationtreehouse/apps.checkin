// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());

jest.mock("@mantine/modals", () => ({ modals: { openConfirmModal: jest.fn() } }));

import { modals } from "@mantine/modals";
import { act, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications, notificationsStore } from "@mantine/notifications";
import { pressFromKeyboard, renderWithProviders, mockFetchJson, setSession, resetRtl } from "@/test-helpers/rtl";
import { jsonBody } from "@/test-helpers/jsonBody";
import { settleAfter } from "@/test-helpers/settle";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "@/lib/membership/positionCheckCode";
import { LAST_CERTIFIER_CODE } from "@/lib/shop/lastCertifierCode";
import { ToolManagementPanel } from "../ToolManagementPanel";

// Note: GrantForm's member/tool Select mounts its option list in the DOM even
// closed, so a name that's also a Select option (e.g. "Alice" as a member
// option) matches twice. Where that collides, assertions below scope to the
// Mantine <Text> ("p") that renders the roster row, not the Select's <span>.
//
// GrantForm's certify flow uses a real Mantine Select/Combobox (searchable for
// Member, plain for Level): clicking the input opens the option list, then the
// option itself must be clicked by its `[role="option"] span` — a plain
// fireEvent.change on the input does not select anything. jsdom also lacks
// scrollIntoView, which Mantine's combobox keyboard-nav effect calls on open.
beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
});

const TABLE_SAW = { id: 1, name: "Table Saw", safetyGuide: null, _count: { toolStatuses: 2 } };
const LASER = { id: 2, name: "Laser Cutter", safetyGuide: "https://example.com/guide", _count: { toolStatuses: 0 } };
const MEMBERS = [
  { id: 10, name: "Alice", email: "alice@example.com" },
  { id: 11, name: "Bob", email: "bob@example.com" },
];

/** The session's levels for a certifier on Table Saw only. */
const CERTIFIES_TABLE_SAW = [{ toolId: 1, level: "MAY_CERTIFY_OTHERS" }];

/** Open a Select's dropdown and click the option with the given label. */
function pickOption(input: HTMLElement, label: string) {
  fireEvent.click(input);
  fireEvent.click(screen.getByText(label, { selector: '[role="option"] span' }));
}

beforeEach(() => {
  resetRtl();
  jest.mocked(modals.openConfirmModal).mockReset();
});
afterEach(() => act(() => notifications.clean()));

const shown = () => notificationsStore.getState().notifications;

describe("ToolManagementPanel", () => {
  it("loads and renders the tool list", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/tools": [TABLE_SAW, LASER],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    expect(await screen.findByText("Table Saw")).toBeInTheDocument();
    expect(screen.getByText("Laser Cutter")).toBeInTheDocument();
    expect(screen.getByText("2 certified")).toBeInTheDocument();
  });

  it("renders a valid https safety guide as a link", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/tools": [LASER],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    const link = await screen.findByRole("link", { name: "Safety Guide ↗" });
    expect(link).toHaveAttribute("href", "https://example.com/guide");
  });

  it.each([
    ["plain text", "see the binder by the saw"],
    ["a javascript: value", "javascript:alert(1)"],
  ])("renders a stored %s guide as text with no link", async (_what, guide) => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/tools": [{ ...TABLE_SAW, safetyGuide: guide }],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    expect(await screen.findByText(`${guide} (not a valid link; edit the guide)`)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Safety Guide ↗" })).not.toBeInTheDocument();
    expect(document.querySelector(`a[href="${guide}"]`)).toBeNull();
  });

  it("expanding a tool fetches and shows its certified-members roster", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications?toolId=1": [
        { personId: 10, toolId: 1, level: "CERTIFIED", person: { id: 10, name: "Alice" } },
      ],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));

    expect(await screen.findByText("Alice", { selector: "p" })).toBeInTheDocument();
  });

  it("edits a tool's safety guide URL (PATCH) and shows the success message", async () => {
    // Single tool in the list: ToolsTab's certs Collapse content stays mounted
    // (just visually hidden) for every card, so a second tool here would make
    // "Edit guide" ambiguous.
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/shop/tools/1": { success: true, tool: { ...TABLE_SAW, safetyGuide: "https://new.example.com" } },
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Edit guide" }));
    // Modal mounts a tick after the click (Mantine portal), not synchronously.
    fireEvent.change(await screen.findByPlaceholderText("https://..."), { target: { value: "https://new.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith("/api/shop/tools/1", expect.objectContaining({ method: "PATCH" }));
    });
    await waitFor(() => expect(shown()).toEqual([expect.objectContaining({ color: "green", message: "Safety guide updated." })]));
  });

  it("renames a tool: sends the trimmed name in a PATCH and reloads the tool list", async () => {
    setSession({ id: 1, isBoardMember: true });
    const fetchMock = mockFetchJson({
      "/api/shop/tools/1": { success: true, tool: { ...TABLE_SAW, name: "Panel Saw" } },
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    fireEvent.change(await screen.findByLabelText("Tool name"), { target: { value: "  Panel Saw  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/shop/tools/1", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Panel Saw" }) })),
    );
    await waitFor(() => expect(shown()).toEqual([expect.objectContaining({ color: "green", message: "Tool renamed." })]));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === "/api/shop/tools").length).toBe(2));
  });

  it("a refused rename shows the route's error and keeps the dialog open", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PATCH") return { ok: false, status: 409, ...jsonBody({ error: "A tool with that name already exists." }) } as Response;
      if (url.includes("/api/shop/tools")) return { ok: true, ...jsonBody([TABLE_SAW]) } as Response;
      if (url.includes("/api/shop/org-members")) return { ok: true, ...jsonBody({ orgMembers: MEMBERS }) } as Response;
      return { ok: false, status: 404, ...jsonBody({}) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    fireEvent.change(await screen.findByLabelText("Tool name"), { target: { value: "Laser Cutter" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(shown()).toEqual([expect.objectContaining({ color: "red", message: "A tool with that name already exists.", autoClose: false })]),
    );
    expect(screen.getByLabelText("Tool name")).toBeInTheDocument();
  });

  it.each([["blank", "   "], ["unchanged", " Table Saw "]])("disables Save while the new name is %s", async (_what, value) => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Rename" }));
    fireEvent.change(await screen.findByLabelText("Tool name"), { target: { value } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("hides Rename from a certifier who is not Board or sysadmin", async () => {
    setSession({ id: 1, toolStatuses: CERTIFIES_TABLE_SAW });
    mockFetchJson({
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    await screen.findByText("Table Saw");
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();
  });

  it("By Person tab: lists members and loads a member's certifications on expand", async () => {
    // Single member: same shared-Collapse-content reasoning as the tool list above.
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications?personId=10": [
        { personId: 10, toolId: 1, level: "CERTIFIED", tool: { id: 1, name: "Table Saw" } },
      ],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: [MEMBERS[0]] },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "By Person" }));
    fireEvent.click(await screen.findByText("Alice"));

    expect(await screen.findByText("Table Saw", { selector: "p" })).toBeInTheDocument();
  });

  it("All Assignments tab: renders the person x tool matrix from ?all=true", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications?all=true": [
        {
          personId: 10,
          toolId: 1,
          level: "CERTIFIED",
          person: { id: 10, name: "Alice" },
          tool: { id: 1, name: "Table Saw" },
        },
      ],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "All Assignments" }));

    expect(await screen.findByText("1 assignment")).toBeInTheDocument();
  });

  it("shows a Forbidden alert for a user with none of the required roles", async () => {
    setSession({ id: 1 });
    mockFetchJson({
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    expect(await screen.findByText(/Forbidden/)).toBeInTheDocument();
  });

  it("non-admin certifier: hides Edit guide, excludes the Certifier level option, and grants a certification", async () => {
    // Certifier via toolStatuses, not sysadmin/board.
    setSession({ id: 1, isSysadmin: false, isBoardMember: false, toolStatuses: CERTIFIES_TABLE_SAW });
    const fetchMock = mockFetchJson({
      "/api/shop/certifications?toolId=1": [],
      "/api/shop/certifications": { success: true },
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));
    const memberInput = await screen.findByPlaceholderText("-- Person --");
    expect(screen.queryByRole("button", { name: "Edit guide" })).not.toBeInTheDocument();

    const levelInput = screen.getByDisplayValue("Certified");
    fireEvent.click(levelInput);
    expect(screen.queryByText("Certifier", { selector: '[role="option"] span' })).not.toBeInTheDocument();

    pickOption(memberInput, "Alice");
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    expect(await screen.findByText("Confirm Certification")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/shop/certifications", expect.objectContaining({ method: "POST" })),
    );
    await waitFor(() =>
      expect(shown()).toEqual([expect.objectContaining({ color: "green", message: "Certification updated for Alice on Table Saw." })]),
    );
  });

  describe("a level holder whose household is not active", () => {
    const optionLabels = () => screen.queryAllByRole("option", { hidden: true }).map(o => o.textContent);

    async function openTableSaw(level: string, orgMembers: object | null = { orgMembers: MEMBERS }) {
      setSession({ id: 1, isBoardMember: true, toolStatuses: CERTIFIES_TABLE_SAW });
      const fetchMock = mockFetchJson({
        "/api/shop/certifications?toolId=1": [
          { personId: 10, toolId: 1, level: "BASIC", person: { id: 10, name: "Alice" } },
          { personId: 20, toolId: 1, level, person: { id: 20, name: "Carol" } },
        ],
        "/api/shop/certifications": { success: true },
        "/api/shop/tools": [TABLE_SAW],
        ...(orgMembers && { "/api/shop/org-members": orgMembers }),
      });
      renderWithProviders(<ToolManagementPanel />);
      fireEvent.click(await screen.findByText("Table Saw"));
      return { fetchMock, personInput: await screen.findByPlaceholderText("-- Person --") };
    }

    it("is listed, marked, and can be lowered; the confirmation names the level", async () => {
      const { fetchMock, personInput } = await openTableSaw("MAY_CERTIFY_OTHERS");
      pickOption(personInput, "Carol (household not active)");
      pickOption(screen.getByLabelText("Level", { selector: "input" }), "DoF");
      fireEvent.click(screen.getByRole("button", { name: "Grant" }));

      expect(await screen.findByText("DoF", { selector: "strong" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith("/api/shop/certifications", expect.objectContaining({
          method: "POST", body: JSON.stringify({ toolId: 1, personId: 20, level: "DOF" }),
        })),
      );
    });

    it("is listed under the tool and not under By Person", async () => {
      await openTableSaw("DOF");
      expect(await screen.findByText("Carol", { selector: "p" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("tab", { name: "By Person" }));
      const byPerson = within(await screen.findByRole("tabpanel", { name: "By Person" }));
      expect(await byPerson.findByText("Alice")).toBeInTheDocument();
      expect(byPerson.queryByText(/Carol/)).not.toBeInTheDocument();
    });

    it("is offered only lower levels", async () => {
      const { personInput } = await openTableSaw("DOF");
      pickOption(personInput, "Carol (household not active)");
      expect(optionLabels()).toEqual(expect.arrayContaining(["Basic", "Certified"]));
      expect(optionLabels()).not.toEqual(expect.arrayContaining(["DoF"]));
      expect(optionLabels()).not.toEqual(expect.arrayContaining(["Instructor"]));
      expect(optionLabels()).not.toEqual(expect.arrayContaining(["Certifier"]));
    });

    it("needs a level picked when the default level is not lower than the one held", async () => {
      const { personInput } = await openTableSaw("CERTIFIED");
      pickOption(personInput, "Carol (household not active)");
      expect(screen.getByRole("button", { name: "Grant" })).toBeDisabled();
      pickOption(screen.getByLabelText("Level", { selector: "input" }), "Basic");
      expect(screen.getByRole("button", { name: "Grant" })).toBeEnabled();
    });

    it("has nothing to grant at the lowest level", async () => {
      const { personInput } = await openTableSaw("BASIC");
      pickOption(personInput, "Carol (household not active)");
      expect(screen.getByPlaceholderText("No lower level")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Grant" })).toBeDisabled();
    });

    it("is the only addition: active members are unmarked and nobody without a level is added", async () => {
      const { personInput } = await openTableSaw("DOF");
      fireEvent.click(personInput);
      expect(optionLabels().filter(l => /Alice|Bob|Carol|household/.test(l ?? ""))).toEqual(["Alice", "Bob", "Carol (household not active)"]);
    });

    it("marks nobody when the active-member list failed to load", async () => {
      const { personInput } = await openTableSaw("DOF", null);
      fireEvent.click(personInput);
      expect(optionLabels().filter(l => l?.includes("household"))).toEqual([]);
    });
  });

  it("GrantForm: Cancel in the confirm modal closes it without submitting", async () => {
    setSession({ id: 1, isSysadmin: true, toolStatuses: CERTIFIES_TABLE_SAW });
    const fetchMock = mockFetchJson({
      "/api/shop/certifications?toolId=1": [],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));
    const memberInput = await screen.findByPlaceholderText("-- Person --");
    pickOption(memberInput, "Alice");
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    expect(await screen.findByText("Confirm Certification")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Confirm Certification")).not.toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalledWith("/api/shop/certifications", expect.objectContaining({ method: "POST" }));
  });

  it("GrantForm: submitting without a member selected does not open the confirm modal", async () => {
    setSession({ id: 1, isSysadmin: true, toolStatuses: CERTIFIES_TABLE_SAW });
    mockFetchJson({
      "/api/shop/certifications?toolId=1": [],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));
    await screen.findByPlaceholderText("-- Person --");
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));

    expect(screen.queryByText("Confirm Certification")).not.toBeInTheDocument();
  });

  it("GrantForm: shows the server's error message on a failed grant", async () => {
    setSession({ id: 1, isSysadmin: true, toolStatuses: CERTIFIES_TABLE_SAW });
    // mockFetchJson always answers a matched route with ok:true, so a real
    // ok:false response needs a method-aware stub (GET the roster, POST fails).
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST") {
        return { ok: false, status: 400, ...jsonBody(({ error: "Level exceeds your authorization." })) } as Response;
      }
      if (url.includes("/api/shop/certifications?toolId=1")) return { ok: true, ...jsonBody([]) } as Response;
      if (url.includes("/api/shop/tools")) return { ok: true, ...jsonBody([TABLE_SAW]) } as Response;
      if (url.includes("/api/shop/org-members")) return { ok: true, ...jsonBody(({ orgMembers: MEMBERS })) } as Response;
      return { ok: false, status: 404, ...jsonBody(({})) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));
    const memberInput = await screen.findByPlaceholderText("-- Person --");
    pickOption(memberInput, "Alice");
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(shown()).toEqual([expect.objectContaining({ color: "red", message: "Level exceeds your authorization.", autoClose: false })]),
    );
    // The confirm modal stays open so the grant can be retried.
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
  });

  it("ToolsTab: collapses an expanded tool on second click", async () => {
    // Single tool: a second card's Collapse content stays mounted (just hidden),
    // so a second tool here would make the "Alice" roster row ambiguous.
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications?toolId=1": [
        { personId: 10, toolId: 1, level: "CERTIFIED", person: { id: 10, name: "Alice" } },
      ],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));
    expect(await screen.findByText("Alice", { selector: "p" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Table Saw"));
    await waitFor(() => expect(screen.queryByText("Alice", { selector: "p" })).not.toBeInTheDocument());
  });

  it("ToolsTab: search filters the tool list to 'No tools match'", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/tools": [TABLE_SAW, LASER],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    await screen.findByText("Table Saw");
    fireEvent.change(screen.getByPlaceholderText("Search tools..."), { target: { value: "nonexistent" } });
    expect(await screen.findByText("No tools match.")).toBeInTheDocument();
  });

  it("ToolsTab: a failed safety-guide save shows the failure message", async () => {
    // mockFetchJson can't produce ok:false for a matched route (and "/api/shop/tools"
    // would otherwise substring-match the PATCH to .../tools/1), so a method-aware
    // stub is needed to fail just the PATCH.
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PATCH") return { ok: false, status: 400, ...jsonBody(({ error: "Enter a valid URL." })) } as Response;
      if (url.includes("/api/shop/tools")) return { ok: true, ...jsonBody([TABLE_SAW]) } as Response;
      if (url.includes("/api/shop/org-members")) return { ok: true, ...jsonBody(({ orgMembers: MEMBERS })) } as Response;
      return { ok: false, status: 404, ...jsonBody(({})) } as Response;
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("button", { name: "Edit guide" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(shown()).toEqual([expect.objectContaining({ color: "red", message: "Enter a valid URL.", autoClose: false })]),
    );
  });

  it("ToolsTab: saving the guide while the tool is expanded refetches its certifications", async () => {
    setSession({ id: 1, isSysadmin: true });
    const fetchMock = mockFetchJson({
      "/api/shop/certifications?toolId=1": [],
      "/api/shop/tools/1": { success: true, tool: { ...TABLE_SAW, safetyGuide: "https://new.example.com" } },
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByText("Table Saw"));
    await screen.findByText("No certifications yet.");

    fireEvent.click(screen.getByRole("button", { name: "Edit guide" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));

    await waitFor(() => expect(shown()).toEqual([expect.objectContaining({ message: "Safety guide updated." })]));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/shop/certifications?toolId=1")).length).toBe(2));
    const certCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/shop/certifications?toolId=1"));
    expect(certCalls.length).toBe(2);
  });

  it("PersonTab: collapses an expanded member on second click, and filters to 'No members match'", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications?personId=10": [
        { personId: 10, toolId: 1, level: "CERTIFIED", tool: { id: 1, name: "Table Saw" } },
      ],
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: [MEMBERS[0]] },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "By Person" }));
    fireEvent.click(await screen.findByText("Alice"));
    expect(await screen.findByText("Table Saw", { selector: "p" })).toBeInTheDocument();
    fireEvent.click(screen.getByText("Alice"));
    await waitFor(() => expect(screen.queryByText("Table Saw", { selector: "p" })).not.toBeInTheDocument());

    fireEvent.change(screen.getByPlaceholderText("Search people by name, email, or ID..."), { target: { value: "nonexistent" } });
    expect(await screen.findByText("No people match.")).toBeInTheDocument();
  });

  it("PersonTab: grant flow uses the Tool select (prefillMemberId variant)", async () => {
    setSession({ id: 1, isSysadmin: true, toolStatuses: CERTIFIES_TABLE_SAW });
    const fetchMock = mockFetchJson({
      "/api/shop/certifications?personId=10": [],
      "/api/shop/certifications": { success: true },
      "/api/shop/tools": [TABLE_SAW],
      "/api/shop/org-members": { orgMembers: [MEMBERS[0]] },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "By Person" }));
    fireEvent.click(await screen.findByText("Alice"));
    const toolInput = await screen.findByPlaceholderText("-- Tool --");
    pickOption(toolInput, "Table Saw");

    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/shop/certifications", expect.objectContaining({ method: "POST" })),
    );
  });

  it("AllTab: search narrows the matrix by tool or member name", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications?all=true": [
        {
          personId: 10, toolId: 1, level: "CERTIFIED",
          person: { id: 10, name: "Alice" }, tool: { id: 1, name: "Table Saw" },
        },
      ],
      "/api/shop/tools": [TABLE_SAW, LASER],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "All Assignments" }));
    await screen.findByText("1 assignment");

    // Matches a tool name: narrows columns to just that tool.
    fireEvent.change(screen.getByPlaceholderText("Filter by tool or person..."), { target: { value: "Table Saw" } });
    expect(screen.getByText("Table Saw")).toBeInTheDocument();
    expect(screen.queryByText("Laser Cutter")).not.toBeInTheDocument();

    // Matches nothing on either axis: falls back to showing everything.
    fireEvent.change(screen.getByPlaceholderText("Filter by tool or person..."), { target: { value: "zzz" } });
    expect(screen.getByText("Table Saw")).toBeInTheDocument();
    expect(screen.getByText("Laser Cutter")).toBeInTheDocument();
  });
});

describe("ToolManagementPanel grant form offers only what the route accepts", () => {
  const LEVELS = ["Basic", "Certified", "DoF", "Instructor", "Certifier"];
  const BOARD_ONLY = "Only the Board can change the level of a certifier.";
  const levelField = () => screen.getByLabelText("Level", { selector: "input" });
  const options = () => screen.queryAllByRole("option", { hidden: true }).map(o => o.textContent ?? "");
  const levelsOffered = () => options().filter(o => LEVELS.includes(o));

  type Holder = { id: number; name: string; level: string };

  function renderPanel(user: Record<string, unknown>, holders: Holder[] = []) {
    setSession({ id: 1, ...user });
    const onTableSaw = holders.map(h => ({ personId: h.id, toolId: 1, level: h.level, person: { id: h.id, name: h.name }, tool: { id: 1, name: "Table Saw" } }));
    mockFetchJson({
      "/api/shop/certifications?toolId=1": onTableSaw,
      "/api/shop/certifications?toolId=2": [],
      "/api/shop/certifications?personId=10": onTableSaw.filter(c => c.personId === 10),
      "/api/shop/tools": [TABLE_SAW, LASER],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);
  }

  async function pickPersonOnTableSaw(label: string) {
    fireEvent.click(await screen.findByText("Table Saw"));
    pickOption(await screen.findByPlaceholderText("-- Person --"), label);
    if (!(levelField() as HTMLInputElement).disabled) fireEvent.click(levelField());
  }

  async function openAliceByPerson() {
    fireEvent.click(await screen.findByRole("tab", { name: "By Person" }));
    fireEvent.click(await screen.findByRole("button", { name: "Alice" }));
    return screen.findByPlaceholderText("-- Tool --");
  }

  it("gives a certifier of one tool the form on that tool, and no form on the other", async () => {
    renderPanel({ toolStatuses: CERTIFIES_TABLE_SAW });
    fireEvent.click(await screen.findByText("Laser Cutter"));
    expect(await screen.findByText("No certifications yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Grant" })).not.toBeInTheDocument();

    await pickPersonOnTableSaw("Alice");
    expect(levelsOffered()).toEqual(["Basic", "Certified", "DoF", "Instructor"]);
  });

  it("lists only the certifier's own tools for a person", async () => {
    renderPanel({ toolStatuses: [...CERTIFIES_TABLE_SAW, { toolId: 2, level: "INSTRUCTOR" }] });
    fireEvent.click(await openAliceByPerson());
    expect(options()).toEqual(["Table Saw"]);
    expect(levelField()).toBeDisabled();
  });

  it.each(["isBoardMember", "isSysadmin"])("lists every tool to %s, with only Certifier on a tool they don't certify", async (role) => {
    renderPanel({ [role]: true });
    const toolInput = await openAliceByPerson();
    fireEvent.click(toolInput);
    expect(options()).toEqual(["Table Saw", "Laser Cutter"]);

    fireEvent.click(screen.getByText("Laser Cutter", { selector: '[role="option"] span' }));
    expect(screen.getByRole("button", { name: "Grant" })).toBeDisabled();
    fireEvent.click(levelField());
    expect(levelsOffered()).toEqual(["Certifier"]);
  });

  it("offers a Board member every level for someone who is a certifier", async () => {
    renderPanel({ isBoardMember: true }, [{ id: 10, name: "Alice", level: "MAY_CERTIFY_OTHERS" }]);
    await pickPersonOnTableSaw("Alice");
    expect(levelsOffered()).toEqual(LEVELS);
  });

  it.each([
    ["a sysadmin", { isSysadmin: true }],
    ["a certifier on the tool", { toolStatuses: CERTIFIES_TABLE_SAW }],
  ])("tells %s that a certifier's level is the Board's to change, under the tool and under the person", async (_who, user) => {
    renderPanel(user, [{ id: 10, name: "Alice", level: "MAY_CERTIFY_OTHERS" }]);
    await pickPersonOnTableSaw("Alice");
    expect(screen.getByText(BOARD_ONLY)).toBeInTheDocument();
    expect(levelField()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Grant" })).toBeDisabled();

    const toolInput = await openAliceByPerson();
    expect(screen.queryByText(BOARD_ONLY)).not.toBeInTheDocument();
    pickOption(toolInput, "Table Saw");
    expect(screen.getByText(BOARD_ONLY)).toBeInTheDocument();
  });

  it("offers a certifier only lower levels for someone outside an active member household", async () => {
    renderPanel({ toolStatuses: CERTIFIES_TABLE_SAW }, [{ id: 20, name: "Carol", level: "DOF" }]);
    await pickPersonOnTableSaw("Carol (household not active)");
    expect(levelsOffered()).toEqual(["Basic", "Certified"]);
  });

  it("tells a Board member who doesn't certify the tool that a certifier must lower such a person", async () => {
    renderPanel({ isBoardMember: true }, [{ id: 20, name: "Carol", level: "DOF" }]);
    await pickPersonOnTableSaw("Carol (household not active)");
    expect(screen.getByText("Only a certifier on this tool can lower this person's level.")).toBeInTheDocument();
    expect(levelField()).toBeDisabled();
  });
});

describe("ToolManagementPanel warnings", () => {
  const WARNINGS = [
    ["the background check", "Certifier", "MAY_CERTIFY_OTHERS", CHECK_ACKNOWLEDGEMENT_CODE, "acknowledgeCheck", "Alice isn't current on their background check", "Got it"],
    ["the last certifier", "Basic", "BASIC", LAST_CERTIFIER_CODE, "acknowledgeLastCertifier", "Table Saw will have no working certifier", "Lower anyway"],
  ] as const;

  /** Grants Alice `label` on Table Saw; the route warns with `code` until the body carries `field`. */
  async function grantUntilWarned(label: string, code: string, field: string) {
    setSession({ id: 1, isBoardMember: true, toolStatuses: CERTIFIES_TABLE_SAW });
    const posted: Record<string, unknown>[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string);
        posted.push(body);
        return (body[field] ? { ok: true, status: 200, ...jsonBody({ success: true }) } : { ok: false, status: 409, ...jsonBody({ error: "The warning.", code }) }) as Response;
      }
      if (url.includes("/api/shop/certifications")) return { ok: true, ...jsonBody([]) } as Response;
      if (url.includes("/api/shop/tools")) return { ok: true, ...jsonBody([TABLE_SAW]) } as Response;
      return { ok: true, ...jsonBody({ orgMembers: MEMBERS }) } as Response;
    }) as unknown as typeof fetch;
    renderWithProviders(<ToolManagementPanel />);
    fireEvent.click(await screen.findByText("Table Saw"));
    pickOption(await screen.findByPlaceholderText("-- Person --"), "Alice");
    pickOption(screen.getByLabelText("Level", { selector: "input" }), label);
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(modals.openConfirmModal).toHaveBeenCalledTimes(1));
    return { posted, dialog: jest.mocked(modals.openConfirmModal).mock.calls[0][0] };
  }

  it.each(WARNINGS)("asks about %s, then resends the grant with the acknowledgement", async (_what, label, level, code, field, title, confirm) => {
    const { posted, dialog } = await grantUntilWarned(label, code, field);
    expect(dialog.title).toBe(title);
    expect(dialog.labels).toEqual({ confirm, cancel: "Cancel" });
    expect(shown()).toEqual([]);

    await act(async () => dialog.onConfirm?.());
    await waitFor(() => expect(posted).toEqual([
      { toolId: 1, personId: 10, level },
      { toolId: 1, personId: 10, level, [field]: true },
    ]));
    await waitFor(() => expect(shown()).toEqual([expect.objectContaining({ color: "green", message: "Certification updated for Alice on Table Saw." })]));
  });

  it.each(WARNINGS)("sends nothing more when %s warning is cancelled, and keeps the picks", async (_what, label, _level, code, field) => {
    const { posted, dialog } = await grantUntilWarned(label, code, field);
    await act(async () => dialog.onCancel?.());
    expect(posted).toHaveLength(1);
    expect(shown()).toEqual([]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Grant" })).toBeEnabled());
    expect(screen.getByPlaceholderText("-- Person --")).toHaveValue("Alice");
  });
});

describe("ToolManagementPanel failed load", () => {
  it("shows an error with a retry, never the empty state, when the tools fail to load", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/shop/org-members": { orgMembers: MEMBERS } });
    renderWithProviders(<ToolManagementPanel />);

    await settleAfter("/api/shop/tools");
    expect(screen.queryByText("No tools match.")).not.toBeInTheDocument();
    expect(await screen.findByText("Couldn't load tools")).toBeInTheDocument();

    mockFetchJson({ "/api/shop/tools": [TABLE_SAW], "/api/shop/org-members": { orgMembers: MEMBERS } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Table Saw")).toBeInTheDocument();
  });

  it("shows an error with a retry, never the empty state, when the members fail to load", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/shop/tools": [TABLE_SAW] });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "By Person" }));
    await settleAfter("/api/shop/org-members");
    expect(screen.queryByText("No people match.")).not.toBeInTheDocument();
    expect(await screen.findByText("Couldn't load people")).toBeInTheDocument();
  });

  it.each([
    ["a tool", "All Tools", "Table Saw", "No certifications yet."],
    ["a person", "By Person", "Alice", "No certifications."],
  ])("shows an error, never the empty text, when %s's certifications fail to load", async (_what, tab, row, emptyText) => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/shop/tools": [TABLE_SAW], "/api/shop/org-members": { orgMembers: MEMBERS } });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: tab }));
    fireEvent.click(await screen.findByText(row));
    await settleAfter("/api/shop/certifications?");
    expect(screen.queryByText(emptyText)).not.toBeInTheDocument();
    expect(await screen.findByText("Couldn't load certifications")).toBeInTheDocument();
  });

  it("shows an error, never the empty text, when all assignments fail to load", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({ "/api/shop/tools": [], "/api/shop/org-members": { orgMembers: MEMBERS } });
    renderWithProviders(<ToolManagementPanel />);

    fireEvent.click(await screen.findByRole("tab", { name: "All Assignments" }));
    await settleAfter("/api/shop/certifications?all=true");
    expect(screen.queryByText("No assignments found.")).not.toBeInTheDocument();
    expect(await screen.findByText("Couldn't load assignments")).toBeInTheDocument();
  });

  it("opens a tool and a person from the keyboard", async () => {
    setSession({ id: 1, isSysadmin: true });
    mockFetchJson({
      "/api/shop/certifications": [],
      "/api/shop/tools": [LASER],
      "/api/shop/org-members": { orgMembers: MEMBERS },
    });
    renderWithProviders(<ToolManagementPanel />);

    const tool = await screen.findByRole("button", { name: "Laser Cutter" });
    expect(tool).toHaveAttribute("aria-expanded", "false");
    pressFromKeyboard(tool);
    expect(tool).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("No certifications yet.")).toBeInTheDocument();

    // The row's other controls act alone.
    fireEvent.click(screen.getByRole("button", { name: "Edit guide" }));
    expect(tool).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(screen.getByRole("tab", { name: "By Person", hidden: true }));
    const person = await screen.findByRole("button", { name: "Bob", hidden: true });
    pressFromKeyboard(person);
    expect(person).toHaveAttribute("aria-expanded", "true");
  });
});
