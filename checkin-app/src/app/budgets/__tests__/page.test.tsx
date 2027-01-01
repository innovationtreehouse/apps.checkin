type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
jest.mock("@mantine/modals", () => ({ modals: { openConfirmModal: jest.fn() } }));

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { modals } from "@mantine/modals";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "@/lib/membership/positionCheckCode";
import { renderWithProviders, setSession, resetRtl } from "@/test-helpers/rtl";
import BudgetsPage from "../page";

const programBucket = {
  id: 7,
  name: "Robotics",
  isOrgLevel: false,
  archivedAt: null,
  quickBooksClassId: null,
};

type Reply = () => Promise<Response>;
type Reads = Partial<Record<"buckets" | "classes" | "approvers" | "approverOptions", Reply>>;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

function htmlResponse(status: number): Response {
  return new Response("<html>Unavailable</html>", { status });
}

// GETs serve the page's lists, unless `reads` overrides one; every other method answers with `write`.
function mockServer(write: Reply, reads: Reads = {}) {
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (init?.method) return write();
    if (url.includes("/quickbooks-classes")) {
      return reads.classes ? reads.classes() : jsonResponse(200, [{ id: "12", name: "Shop", active: true }]);
    }
    if (url.includes("/approver-options")) {
      return reads.approverOptions ? reads.approverOptions() : jsonResponse(200, [{ id: 9, name: "Tess Treasurer" }]);
    }
    if (url.includes("/approvers")) {
      if (reads.approvers) return reads.approvers();
      return jsonResponse(200, [{ budgetOwnerId: 7, personId: 9, name: "Tess Treasurer", role: "TREASURER" }]);
    }
    if (reads.buckets) return reads.buckets();
    return jsonResponse(200, [programBucket]);
  }) as unknown as typeof fetch;
}

const ok: Reply = async () => jsonResponse(200, {});

async function pickNewClass() {
  fireEvent.click(await screen.findByRole("textbox", { name: "QuickBooks Class" }));
  fireEvent.click(await screen.findByRole("option", { name: "Shop" }));
}

async function createBucket() {
  renderWithProviders(<BudgetsPage />);
  fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Shop" } });
  await pickNewClass();
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
}

beforeEach(() => {
  resetRtl();
  (notifications.show as jest.Mock).mockClear();
  (notifications.hide as jest.Mock).mockClear();
  (modals.openConfirmModal as jest.Mock).mockReset();
  setSession({ id: 1, isFinance: true, isBoardMember: true });
});

describe("budgets page create submit", () => {
  const writeCount = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method).length;

  it("enables Create only once a name and a QuickBooks Class are set, and sends the Class", async () => {
    mockServer(ok);
    renderWithProviders(<BudgetsPage />);
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Shop" } });
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();

    await pickNewClass();
    const button = screen.getByRole("button", { name: "Create" });
    expect(button).toBeEnabled();
    fireEvent.click(button);

    await waitFor(() => expect(writeCount()).toBe(1));
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/budget-owners",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "Shop", isOrgLevel: false, quickBooksClassId: "12" }) }),
    );
  });

  it("sends one create while the first is in flight", async () => {
    let release: (res: Response) => void = () => {};
    mockServer(() => new Promise<Response>((resolve) => { release = resolve; }));
    await createBucket();

    const button = screen.getByRole("button", { name: "Create" });
    fireEvent.click(button);

    expect(writeCount()).toBe(1);
    expect(button).toBeDisabled();

    await act(async () => { release(jsonResponse(200, {})); });
    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue(""));
  });

  it("lets finance create again after a failure", async () => {
    mockServer(async () => jsonResponse(500, { error: "Refused" }));
    await createBucket();

    const button = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(button).toBeEnabled());

    fireEvent.click(button);
    await waitFor(() => expect(writeCount()).toBe(2));
  });
});

describe("budgets page write errors", () => {
  it("shows the server's error and status in a red chip that stays up", async () => {
    mockServer(async () => jsonResponse(409, { error: "That QuickBooks Class is already mapped to another bucket." }));
    await createBucket();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Bucket not created",
      message: "That QuickBooks Class is already mapped to another bucket.",
      autoClose: false,
    })));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("gives the fixed text when the reply carries no JSON error", async () => {
    mockServer(async () => htmlResponse(500));
    await createBucket();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      message: "Something went wrong. Try again.",
    })));
  });

  it.each([502, 504])("asks to check before retrying a create that gets a bare %i", async (status) => {
    mockServer(async () => htmlResponse(status));
    await createBucket();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      message: "The server didn't answer. Reload to check whether your change saved before trying again.",
    })));
  });

  it("says nothing was saved when a sleeping app answers the write with a bare 503", async () => {
    mockServer(async () => htmlResponse(503));
    await createBucket();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      message: "The app was asleep and is starting up. Nothing was saved. Try again in a minute.",
    })));
  });

  it("says the server is unreachable when the request never lands", async () => {
    mockServer(async () => { throw new TypeError("Failed to fetch"); });
    await createBucket();

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      message: "Couldn't reach the server. Check your connection and try again.",
    })));
  });

  it("keeps the form filled when the create fails", async () => {
    mockServer(async () => jsonResponse(400, { error: "name is required" }));
    await createBucket();

    await waitFor(() => expect(notifications.show).toHaveBeenCalled());
    expect(screen.getByLabelText("Name")).toHaveValue("Shop");
  });

  it("shows a save failure in a red chip", async () => {
    mockServer(async () => jsonResponse(400, { error: "name is required" }));
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Bucket not saved",
      message: "name is required",
      autoClose: false,
    })));
  });

  it("archives a bucket only once confirmed", async () => {
    mockServer(ok);
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));

    const archived = () => (global.fetch as jest.Mock).mock.calls.filter(([url, init]) => String(url).endsWith("/archive") && init?.method === "POST");
    expect(modals.openConfirmModal).toHaveBeenCalledWith(expect.objectContaining({ title: "Archive this bucket?" }));
    expect(archived()).toHaveLength(0);

    act(() => (modals.openConfirmModal as jest.Mock).mock.calls[0][0].onConfirm());
    await waitFor(() => expect(archived()).toHaveLength(1));
  });

  it("shows an archive failure in a red chip", async () => {
    (modals.openConfirmModal as jest.Mock).mockImplementation((opts: { onConfirm: () => void }) => opts.onConfirm());
    mockServer(async () => htmlResponse(503));
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Bucket not archived",
      message: "The app was asleep and is starting up. Nothing was saved. Try again in a minute.",
      autoClose: false,
    })));
  });

  it("shows a failed bucket load in place of the table, not an empty list", async () => {
    mockServer(ok, { buckets: async () => jsonResponse(403, { error: "Finance only" }) });
    renderWithProviders(<BudgetsPage />);

    expect(await screen.findByText("Couldn't load buckets")).toBeInTheDocument();
    expect(screen.getByText("Finance only")).toBeInTheDocument();
    expect(screen.queryByText("No buckets.")).not.toBeInTheDocument();
  });

  it("re-reads the buckets after a create, with no reload of its own", async () => {
    mockServer(ok);
    await createBucket();
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Bucket created." })));
    const bucketReads = () => (global.fetch as jest.Mock).mock.calls.filter(([url, init]) => String(url) === "/api/budget-owners?includeArchived=1" && !init?.method);
    await waitFor(() => expect(bucketReads()).toHaveLength(2));
  });

  it("replaces the failure chip on a retry and clears it on success", async () => {
    const replies = [jsonResponse(400, { error: "name is required" }), jsonResponse(400, { error: "name is required" }), jsonResponse(200, {})];
    mockServer(async () => replies.shift() ?? jsonResponse(200, {}));
    await createBucket();
    await waitFor(() => expect(notifications.show).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Bucket created." })));
    const failures = (notifications.show as jest.Mock).mock.calls.filter(([n]) => n.title === "Bucket not created");
    expect(failures).toHaveLength(2);
    expect(failures.every(([n]) => n.id === "Bucket not created")).toBe(true);
    expect((notifications.hide as jest.Mock).mock.calls.filter(([id]) => id === "Bucket not created").length).toBeGreaterThanOrEqual(3);
  });

  it("shows a failed QuickBooks Class load, and the buckets still", async () => {
    mockServer(ok, { classes: async () => jsonResponse(409, { error: "QuickBooks is not connected" }) });
    renderWithProviders(<BudgetsPage />);

    expect(await screen.findByText("Couldn't load QuickBooks Classes")).toBeInTheDocument();
    expect(screen.getByText("QuickBooks is not connected")).toBeInTheDocument();
    expect(screen.getByText("Robotics")).toBeInTheDocument();
  });

  it("shows an approver change failure in a red chip", async () => {
    mockServer(async () => jsonResponse(403, { error: "You can't set a role or flag on yourself or anyone in your own household." }));
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this treasurer?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Approvers not changed",
      message: "You can't set a role or flag on yourself or anyone in your own household.",
      autoClose: false,
    })));
    expect(dialog).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Remove" })).toHaveLength(2); // the row's own, and the open question's
  });

  it("asks before removing a treasurer, naming them and the bucket, and removes only once confirmed", async () => {
    mockServer(async () => jsonResponse(200, []));
    const deletes = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url);
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this treasurer?" });
    expect(dialog).toHaveTextContent("Tess Treasurer will no longer be a treasurer of Robotics");
    expect(dialog).toHaveTextContent("You can add them again here.");
    expect(deletes()).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(deletes()).toEqual(["/api/budget-owners/7/treasurers/9"]));
    expect(await screen.findByText("No treasurers.")).toBeInTheDocument();
  });

  it("shows a failed approvers load in place of the list instead of spinning", async () => {
    mockServer(ok, { approvers: async () => jsonResponse(404, { error: "Bucket not found" }) });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));

    expect(await screen.findByText("Couldn't load approvers")).toBeInTheDocument();
    expect(screen.getByText("Bucket not found")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("shows a failed load of the people for the approver pickers, and the approvers still", async () => {
    mockServer(ok, { approverOptions: async () => jsonResponse(403, { error: "Board only" }) });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));

    expect(await screen.findByText("Couldn't load people for the pickers")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Remove" })).toBeInTheDocument();
  });
});

describe("budgets org-level and restore", () => {
  const writes = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);

  it("saves a changed org-level flag from the edit form", async () => {
    mockServer(ok);
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Org-level/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(writes()).toEqual([[
      "/api/budget-owners/7",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Robotics", quickBooksClassId: null, isOrgLevel: true }) }),
    ]]));
  });

  it("shows the refusal and keeps the form open", async () => {
    mockServer(async () => jsonResponse(409, { error: "The Board must remove this bucket's owner and treasurers first." }));
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Org-level/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Bucket not saved",
      message: "The Board must remove this bucket's owner and treasurers first.",
    })));
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  const archived = async () => jsonResponse(200, [{ ...programBucket, archivedAt: "2026-10-01T00:00:00.000Z" }]);

  it("restores an archived bucket", async () => {
    mockServer(ok, { buckets: archived });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Show archived" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

    await waitFor(() => expect(writes()).toEqual([[
      "/api/budget-owners/7",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ archived: false }) }),
    ]]));
    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message: "Bucket restored." })));
  });

  it("offers no Approvers on an archived bucket", async () => {
    mockServer(ok, { buckets: archived });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Show archived" }));
    await screen.findByRole("button", { name: "Restore" });
    expect(screen.queryByRole("button", { name: "Approvers" })).not.toBeInTheDocument();
  });

  it("offers Restore only on an archived bucket", async () => {
    mockServer(ok);
    renderWithProviders(<BudgetsPage />);
    await screen.findByRole("button", { name: "Archive" });
    expect(screen.queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();
  });

  it("shows a restore failure in a red chip", async () => {
    mockServer(async () => jsonResponse(500, { error: "Refused" }), { buckets: archived });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Show archived" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Bucket not restored",
      message: "Refused",
    })));
  });
});

describe("budgets inactive QuickBooks Classes", () => {
  const classes = async () => jsonResponse(200, [{ id: "12", name: "Shop", active: true }, { id: "14", name: "Retired", active: false }]);
  const writes = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);

  it("offers no inactive Class on create", async () => {
    mockServer(ok, { classes });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("textbox", { name: "QuickBooks Class" }));
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Shop"]);
  });

  it("warns beside the edit picker when the saved Class is inactive, and a rename keeps it", async () => {
    mockServer(ok, { classes, buckets: async () => jsonResponse(200, [{ ...programBucket, quickBooksClassId: "14" }]) });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    const warning = within(dialog).getByText("Retired is inactive in QuickBooks. Pick an active one.").closest<HTMLElement>("[role=alert]")!;
    expect(within(warning).getByRole("button", { name: "Update now" })).toBeInTheDocument();
    const picker = within(dialog).getByRole("textbox", { name: "QuickBooks Class" });
    expect(picker).toHaveValue("");
    fireEvent.click(picker);
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Shop"]);

    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Old robotics" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes()).toEqual([[
      "/api/budget-owners/7",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Old robotics", quickBooksClassId: "14", isOrgLevel: false }) }),
    ]]));
  });
});

describe("budgets approvers owner", () => {
  const people = async () => jsonResponse(200, [{ id: 9, name: "Tess Treasurer" }, { id: 11, name: "Olive Owner" }]);
  const writes = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);

  async function pickOwner(name: string) {
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("textbox", { name: "Owner" }));
    fireEvent.click(await screen.findByRole("option", { name }));
    return dialog;
  }

  it("sends nothing when a name is picked", async () => {
    mockServer(ok, { approverOptions: people });
    const dialog = await pickOwner("Olive Owner");

    expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue("Olive Owner");
    expect(writes()).toHaveLength(0);
  });

  it("disables Save until the pick differs from the saved owner", async () => {
    mockServer(ok, { approverOptions: people });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    const dialog = await screen.findByRole("dialog");

    expect(await within(dialog).findByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("names a saved owner the options leave out", async () => {
    mockServer(ok, { approvers: withOwner, approverOptions: async () => jsonResponse(200, [{ id: 9, name: "Tess Treasurer" }]) });
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    const dialog = await screen.findByRole("dialog");

    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue("Olive Owner"));
  });

  it("saves the picked owner with one PUT and shows the saved owner", async () => {
    mockServer(async () => jsonResponse(200, [
      { budgetOwnerId: 7, personId: 11, name: "Olive Owner", role: "OWNER" },
      { budgetOwnerId: 7, personId: 9, name: "Tess Treasurer", role: "TREASURER" },
    ]), { approverOptions: people });
    const dialog = await pickOwner("Olive Owner");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled());
    expect(writes()).toEqual([[
      "/api/budget-owners/7/owner",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ personId: 11 }) }),
    ]]);
    expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue("Olive Owner");
  });

  it("keeps the pick and shows a red chip when the save fails", async () => {
    mockServer(async () => jsonResponse(403, { error: "You can't set a role or flag on yourself or anyone in your own household." }), {
      approverOptions: people,
    });
    const dialog = await pickOwner("Olive Owner");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
      color: "red",
      title: "Approvers not changed",
      message: "You can't set a role or flag on yourself or anyone in your own household.",
      autoClose: false,
    })));
    expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue("Olive Owner");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled());
  });

  const withOwner = async () => jsonResponse(200, [
    { budgetOwnerId: 7, personId: 11, name: "Olive Owner", role: "OWNER" },
    { budgetOwnerId: 7, personId: 9, name: "Tess Treasurer", role: "TREASURER" },
  ]);

  async function openApprovers() {
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("textbox", { name: "Owner" });
    return dialog;
  }

  it("starts from the saved owner with Save disabled", async () => {
    mockServer(ok, { approverOptions: people, approvers: withOwner });
    const dialog = await openApprovers();

    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue("Olive Owner"));
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("saves a cleared owner as no owner", async () => {
    mockServer(async () => jsonResponse(200, [{ budgetOwnerId: 7, personId: 9, name: "Tess Treasurer", role: "TREASURER" }]), {
      approverOptions: people,
      approvers: withOwner,
    });
    const dialog = await openApprovers();
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue("Olive Owner"));
    fireEvent.click(within(dialog).getByLabelText("Clear owner"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(writes()).toEqual([[
      "/api/budget-owners/7/owner",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ personId: null }) }),
    ]]));
  });

  it("resets an unsaved pick to the saved owner when a treasurer change lands", async () => {
    mockServer(async () => jsonResponse(200, []), { approverOptions: people });
    const dialog = await pickOwner("Olive Owner");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Remove this treasurer?" })).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Owner" })).toHaveValue(""));
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("locks the approver controls while a save is in flight", async () => {
    let answer: (r: Response) => void = () => {};
    mockServer(() => new Promise<Response>((resolve) => { answer = resolve; }), { approverOptions: people });
    const dialog = await pickOwner("Olive Owner");
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Owner" })).toBeDisabled());
    expect(within(dialog).getByRole("button", { name: "Remove" })).toBeDisabled();
    answer(await withOwner());
    await waitFor(() => expect(within(dialog).getByRole("textbox", { name: "Owner" })).toBeEnabled());
    expect(within(dialog).getByRole("button", { name: "Remove" })).toBeEnabled();
  });
});

describe("budgets approvers background check", () => {
  const people = async () => jsonResponse(200, [{ id: 9, name: "Tess Treasurer" }, { id: 11, name: "Olive Owner" }]);
  const writes = () => (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method);
  const needsAck = () => jsonResponse(409, { error: "This person isn't current on their background check.", code: CHECK_ACKNOWLEDGEMENT_CODE });
  const saved = async () => jsonResponse(200, [{ budgetOwnerId: 7, personId: 11, name: "Olive Owner", role: "OWNER" }]);
  type ConfirmOpts = { title: string; labels: { confirm: string }; onConfirm: () => void; onCancel: () => void };
  const confirmOpts = () => (modals.openConfirmModal as jest.Mock).mock.calls[0][0] as ConfirmOpts;

  // The first write answers that the check isn't current; later ones save.
  function needsAckThenSaves() {
    let first = true;
    mockServer(async () => {
      if (first) { first = false; return needsAck(); }
      return saved();
    }, { approverOptions: people });
  }

  async function openApprovers() {
    renderWithProviders(<BudgetsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Approvers" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("textbox", { name: "Owner" });
    return dialog;
  }

  async function saveOwner(name: string) {
    const dialog = await openApprovers();
    fireEvent.click(within(dialog).getByRole("textbox", { name: "Owner" }));
    fireEvent.click(await screen.findByRole("option", { name }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    return dialog;
  }

  it("asks the Board to acknowledge an owner's check, then resends the save with the acknowledgement", async () => {
    needsAckThenSaves();
    await saveOwner("Olive Owner");

    await waitFor(() => expect(modals.openConfirmModal).toHaveBeenCalledTimes(1));
    expect(confirmOpts().title).toBe("Olive Owner isn't current on their background check");
    expect(confirmOpts().labels.confirm).toBe("Got it");
    expect(notifications.show).not.toHaveBeenCalledWith(expect.objectContaining({ color: "red" }));

    await act(async () => confirmOpts().onConfirm());
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual([
      "/api/budget-owners/7/owner",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ personId: 11, acknowledgeCheck: true }) }),
    ]);
  });

  it("sends nothing more when the Board cancels", async () => {
    needsAckThenSaves();
    const dialog = await saveOwner("Olive Owner");

    await waitFor(() => expect(modals.openConfirmModal).toHaveBeenCalledTimes(1));
    await act(async () => confirmOpts().onCancel());
    expect(writes()).toHaveLength(1);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled());
  });

  it("asks the Board to acknowledge a treasurer's check, then resends the add with the acknowledgement", async () => {
    needsAckThenSaves();
    const dialog = await openApprovers();
    fireEvent.click(within(dialog).getByRole("textbox", { name: "Add treasurer" }));
    fireEvent.click(await screen.findByRole("option", { name: "Olive Owner" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    await waitFor(() => expect(modals.openConfirmModal).toHaveBeenCalledTimes(1));
    expect(confirmOpts().title).toBe("Olive Owner isn't current on their background check");
    expect(writes()[0]).toEqual(["/api/budget-owners/7/treasurers/11", expect.objectContaining({ method: "PUT", body: undefined })]);

    await act(async () => confirmOpts().onConfirm());
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual([
      "/api/budget-owners/7/treasurers/11",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ acknowledgeCheck: true }) }),
    ]);
  });
});
