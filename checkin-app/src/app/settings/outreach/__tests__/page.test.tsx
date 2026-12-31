// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { renderWithProviders, setSession, resetRtl } from "@/test-helpers/rtl";
import OutreachSettingsPage from "../page";

const SETTINGS = {
  outreachOpeningSubject: "Time to renew",
  outreachOpeningBody: "Hi {{name}}, please renew by {{deadline}} at {{actionLink}}.",
  outreachReminderSubject: "Reminder: renew",
  outreachReminderBody: "Hi {{name}}, a reminder.",
};
const EMPTY_STATUS = { inFlight: null, lastCompleted: null };

type Route = { status?: number; body: unknown };
function router(routes: Record<string, Partial<Record<string, Route>> | Route>) {
  const fn = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const key = Object.keys(routes).find((k) => url.includes(k));
    let entry = key !== undefined ? routes[key] : undefined;
    if (entry && "body" in entry === false) entry = (entry as Partial<Record<string, Route>>)[method];
    const route = entry as Route | undefined;
    const body = route?.body ?? {};
    const status = route?.status ?? (route ? 200 : 404);
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  resetRtl();
  jest.mocked(notifications.show).mockClear();
  setSession({ id: 1, isBoardMember: true });
});

describe("OutreachSettingsPage", () => {
  it("loads the four fields and renders a live preview", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);

    await screen.findByDisplayValue("Time to renew");
    expect(screen.getAllByDisplayValue(/Hi \{\{name\}\}/)).toHaveLength(2);

    // The body renders in a scriptless sandboxed iframe (XSS hardening), so assert against its srcDoc.
    expect(screen.getByTitle("Opening of renewals: preview").getAttribute("srcdoc")).toMatch(/please renew by 2026-08-01/);
  });

  it("live preview updates as the board types", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    const subjectInputs = screen.getAllByLabelText("Subject");
    fireEvent.change(subjectInputs[0], { target: { value: "Brand new subject for {{name}}" } });

    expect(await screen.findByText("Brand new subject for Jordan Rivera")).toBeInTheDocument();
  });

  it("previews the default wording for a campaign with no saved copy", async () => {
    router({
      "/api/settings/outreach": { body: { settings: { ...SETTINGS, outreachReminderSubject: null, outreachReminderBody: null }, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    expect(await screen.findByText("Reminder: renew by 2026-08-01")).toBeInTheDocument();
    expect(screen.getByTitle("Reminder: preview").getAttribute("srcdoc")).toMatch(/closes on 2026-08-01/);
  });

  it.each([
    ["warns in red that sending is blocked", null, true],
    ["shows no blocked-sending notice", "2026-08-01", false],
  ])("%s when the next deadline is %s", async (_label, nextDeadline, blocked) => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    const opening = await screen.findByRole("button", { name: "Send Opening-of-renewals campaign" });
    const reminder = screen.getByRole("button", { name: "Send Reminder campaign" });

    const notice = screen.queryByRole("alert");
    if (blocked) {
      expect(notice).toHaveTextContent(/membership-year boundary is not set.*sending \(test or campaign\) is blocked until it is configured/);
      expect(notice?.getAttribute("style")).toContain("--mantine-color-red");
      expect(opening).toBeDisabled();
      expect(reminder).toBeDisabled();
    } else {
      expect(notice).not.toBeInTheDocument();
      expect(opening).toBeEnabled();
      expect(reminder).toBeEnabled();
    }
  });

  it("operations can send a campaign but not change the wording", async () => {
    setSession({ id: 1, isOperations: true });
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    expect(screen.getAllByLabelText("Subject")[0]).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save templates" })).toBeDisabled();
    for (const button of screen.getAllByRole("button", { name: /Send test to me/ })) expect(button).toBeDisabled();
    expect(screen.getByRole("button", { name: "Send Opening-of-renewals campaign" })).toBeEnabled();
  });

  it("limits each subject and body to 5,000 characters", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    const boxes = [...screen.getAllByLabelText("Subject"), ...screen.getAllByLabelText("Body")];
    expect(boxes).toHaveLength(4);
    for (const box of boxes) expect(box).toHaveAttribute("maxlength", "5000");
  });

  it.each([{ campaign: "opening", index: 0 }, { campaign: "reminder", index: 1 }])("counts the $campaign body against the limit only once it is near it", async ({ index }) => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    const type = (length: number) => fireEvent.change(screen.getAllByLabelText("Body")[index], { target: { value: "x".repeat(length) } });
    type(4499);
    expect(screen.queryByText(/of 5,000 characters/)).not.toBeInTheDocument();
    type(5000);
    expect(screen.getByText("5,000 of 5,000 characters")).toBeInTheDocument();
  });

  it("loads saved text over the limit whole", async () => {
    const body = "x".repeat(6000);
    router({
      "/api/settings/outreach": { body: { settings: { ...SETTINGS, outreachOpeningBody: body }, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    expect(screen.getAllByLabelText("Body")[0]).toHaveValue(body);
  });

  it("sends a test email for a template", async () => {
    const fetchMock = router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
      "/api/outreach/test-send": { body: { success: true } },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    fireEvent.click(screen.getAllByRole("button", { name: /Send test to me/ })[0]);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/outreach/test-send", expect.objectContaining({ method: "POST" })));
    const [, init] = fetchMock.mock.calls.find(([url]) => url === "/api/outreach/test-send")!;
    expect(JSON.parse(String(init?.body))).toEqual(expect.objectContaining({ emailType: "opening", subject: "Time to renew" }));
  });

  it("rejects saving an unknown token with a visible error", async () => {
    router({
      "/api/settings/outreach": { GET: { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } }, PUT: { status: 400, body: { error: "Unknown token {{bogus}} in outreachOpeningSubject" } } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");

    const subjectInputs = screen.getAllByLabelText("Subject");
    fireEvent.change(subjectInputs[0], { target: { value: "{{bogus}}" } });
    fireEvent.click(screen.getByRole("button", { name: "Save templates" }));

    await waitFor(() =>
      expect(notifications.show).toHaveBeenCalledWith(
        expect.objectContaining({ color: "red", message: "Unknown token {{bogus}} in outreachOpeningSubject", autoClose: false }),
      ),
    );
  });

  describe("sending a campaign", () => {
    type Answer = Route | Promise<Route>;
    const counts = (queued: number, leadsWithoutEmail = 0) => ({ queued, leadsWithoutEmail, total: queued });
    const IN_FLIGHT = { id: 5, emailType: "reminder", startedAt: new Date().toISOString(), completedAt: null, counts: { queued: 3, sent: 7, failed: 0, skipped_denied: 0, skipped_not_member: 0, skipped_not_audience: 0, sending: 0, stuck: 0, dismissed: 0, total: 10 } };

    /** Answers the send route's preview and create separately, and records what the page posted. */
    function sendRoutes({ preview, create, status }: { preview: Route; create?: () => Answer; status?: () => unknown }) {
      const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
      global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (init?.method === "POST") posted.push({ url, body });
        let route: Route = { status: 404, body: {} };
        if (url.includes("/api/settings/outreach")) route = { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } };
        else if (url.includes("/api/outreach/status")) route = { body: status?.() ?? EMPTY_STATUS };
        else if (url.includes("/api/outreach/process-batch")) route = { body: { bulkSendId: 1, processed: 10, remaining: 0 } };
        else if (url.includes("/api/outreach/send")) route = body.preview === true ? preview : await (create?.() ?? route);
        const code = route.status ?? 200;
        return { ok: code < 400, status: code, json: async () => route.body, text: async () => JSON.stringify(route.body) } as Response;
      }) as unknown as typeof fetch;
      return {
        creates: () => posted.filter((p) => p.url === "/api/outreach/send" && p.body.preview !== true).map((p) => p.body),
        previews: () => posted.filter((p) => p.url === "/api/outreach/send" && p.body.preview === true).map((p) => p.body),
        drains: () => posted.filter((p) => p.url === "/api/outreach/process-batch").map((p) => p.body),
      };
    }

    async function openConfirm(button = "Send Opening-of-renewals campaign") {
      fireEvent.click(await screen.findByRole("button", { name: button }));
      return screen.findByRole("dialog", { name: "Confirm send" });
    }
    const dialogGone = () => waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirm send" })).not.toBeInTheDocument());

    it("shows the counts first, and creates and drains the send only on Send now", async () => {
      const calls = sendRoutes({
        preview: { body: { counts: counts(10, 1) } },
        create: () => ({ status: 201, body: { bulkSend: { id: 1 }, counts: counts(10, 1) } }),
      });
      renderWithProviders(<OutreachSettingsPage />);

      const modal = await openConfirm();
      expect(within(modal).getByText(/This will send to/)).toHaveTextContent("This will send to 10 recipient(s). 1 household lead(s) have no email");
      expect(calls.creates()).toEqual([]);

      fireEvent.click(within(modal).getByRole("button", { name: "Send now" }));

      await waitFor(() => expect(calls.drains()).toEqual([{ bulkSendId: 1 }]));
      expect(calls.creates()).toEqual([{ emailType: "opening" }]);
      await dialogGone();
      expect(notifications.show).not.toHaveBeenCalled();
    });

    it("has no audience picker; each email type previews and sends only its type", async () => {
      const calls = sendRoutes({
        preview: { body: { counts: counts(2) } },
        create: () => ({ status: 201, body: { bulkSend: { id: 2 }, counts: counts(2) } }),
      });
      renderWithProviders(<OutreachSettingsPage />);

      const modal = await openConfirm("Send Reminder campaign");
      expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
      expect(calls.previews()).toEqual([{ emailType: "reminder", preview: true }]);
      fireEvent.click(within(modal).getByRole("button", { name: "Send now" }));
      await waitFor(() => expect(calls.creates()).toEqual([{ emailType: "reminder" }]));
    });

    it.each([
      ["Cancel", (modal: HTMLElement) => fireEvent.click(within(modal).getByRole("button", { name: "Cancel" }))],
      ["Escape", (modal: HTMLElement) => fireEvent.keyDown(modal, { key: "Escape" })],
    ])("%s creates nothing, and another campaign can then be started", async (_label, dismiss) => {
      const calls = sendRoutes({ preview: { body: { counts: counts(10) } } });
      renderWithProviders(<OutreachSettingsPage />);

      dismiss(await openConfirm());
      await dialogGone();
      await openConfirm("Send Reminder campaign");

      expect(calls.previews().map((p) => p.emailType)).toEqual(["opening", "reminder"]);
      expect(calls.creates()).toEqual([]);
      expect(calls.drains()).toEqual([]);
    });

    it("says there is nobody to send to, and offers no Send now", async () => {
      sendRoutes({ preview: { body: { counts: counts(0, 3) } } });
      renderWithProviders(<OutreachSettingsPage />);

      const modal = await openConfirm();
      expect(within(modal).getByText(/There is nobody to send to\. 3 household lead\(s\) have no email/)).toBeInTheDocument();
      expect(within(modal).queryByRole("button", { name: "Send now" })).not.toBeInTheDocument();
      fireEvent.click(within(modal).getByRole("button", { name: "Close" }));
      await dialogGone();
    });

    it.each([
      ["drains it", 8, [{ bulkSendId: 1 }]],
      ["drains nothing when nobody is left", 0, []],
    ])("says how many the send really goes to when that changed, and %s", async (_label, real, drained) => {
      const calls = sendRoutes({
        preview: { body: { counts: counts(10) } },
        create: () => ({ status: 201, body: { bulkSend: { id: 1 }, counts: counts(real) } }),
      });
      renderWithProviders(<OutreachSettingsPage />);

      fireEvent.click(within(await openConfirm()).getByRole("button", { name: "Send now" }));

      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({
        color: "yellow", message: expect.stringContaining(`This send goes to ${real} recipient(s), not 10.`),
      })));
      await dialogGone();
      expect(calls.drains()).toEqual(drained);
    });

    it("posts one create however often Send now is pressed, and stays open until it answers", async () => {
      let answer: (r: Route) => void = () => {};
      const calls = sendRoutes({
        preview: { body: { counts: counts(10) } },
        create: () => new Promise<Route>((resolve) => { answer = resolve; }),
      });
      renderWithProviders(<OutreachSettingsPage />);

      const modal = await openConfirm();
      const sendNow = within(modal).getByRole("button", { name: "Send now" });
      fireEvent.click(sendNow);
      fireEvent.click(sendNow);
      fireEvent.keyDown(modal, { key: "Escape" });
      expect(within(modal).getByRole("button", { name: "Cancel" })).toBeDisabled();
      await waitFor(() => expect(calls.creates()).toHaveLength(1));

      answer({ status: 201, body: { bulkSend: { id: 1 }, counts: counts(10) } });
      await dialogGone();
      expect(calls.creates()).toHaveLength(1);
    });

    it("shows a refused create's message and keeps the window open", async () => {
      const calls = sendRoutes({
        preview: { body: { counts: counts(10) } },
        create: () => ({ status: 400, body: { error: "Boundary not set" } }),
      });
      renderWithProviders(<OutreachSettingsPage />);

      const modal = await openConfirm();
      fireEvent.click(within(modal).getByRole("button", { name: "Send now" }));

      await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "Boundary not set" })));
      await waitFor(() => expect(within(modal).getByRole("button", { name: "Send now" })).toBeEnabled());
      expect(calls.drains()).toEqual([]);
    });

    it("on a 409, shows the message, closes the window and shows the send already in progress", async () => {
      let started = false;
      const calls = sendRoutes({
        preview: { body: { counts: counts(10) } },
        create: () => { started = true; return { status: 409, body: { error: "A send is already in progress." } }; },
        status: () => (started ? { inFlight: IN_FLIGHT, lastCompleted: null } : EMPTY_STATUS),
      });
      renderWithProviders(<OutreachSettingsPage />);

      fireEvent.click(within(await openConfirm()).getByRole("button", { name: "Send now" }));

      expect(await screen.findByRole("button", { name: "Resume send" })).toBeInTheDocument();
      expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", message: "A send is already in progress." }));
      await dialogGone();
      expect(calls.drains()).toEqual([]);
    });
  });

  it("offers Resume for an in-flight send reported by status", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": {
        body: {
          inFlight: { id: 5, emailType: "opening", startedAt: new Date().toISOString(), completedAt: null, counts: { queued: 3, sent: 7, failed: 0, skipped_denied: 0, skipped_not_member: 0, skipped_not_audience: 0, sending: 0, stuck: 0, dismissed: 0, total: 10 } },
          lastCompleted: null,
        },
      },
    });
    renderWithProviders(<OutreachSettingsPage />);

    expect(await screen.findByRole("button", { name: "Resume send" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send Opening-of-renewals campaign/ })).not.toBeInTheDocument();
  });

  it("shows a Retry-failed button when the last completed send had failures", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": {
        body: {
          inFlight: null,
          lastCompleted: { id: 9, emailType: "reminder", startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), counts: { queued: 0, sent: 8, failed: 2, skipped_denied: 0, skipped_not_member: 0, skipped_not_audience: 0, sending: 0, stuck: 0, dismissed: 0, total: 10 } },
        },
      },
    });
    renderWithProviders(<OutreachSettingsPage />);

    expect(await screen.findByRole("button", { name: /Retry 2 failed/ })).toBeInTheDocument();
  });

  it("shows stuck and dismissed messages and sends the stuck ones to the Problems list, not to Retry", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": {
        body: {
          inFlight: null,
          lastCompleted: { id: 9, emailType: "reminder", startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), counts: { queued: 0, sent: 7, failed: 0, skipped_denied: 0, skipped_not_member: 0, skipped_not_audience: 0, sending: 0, stuck: 2, dismissed: 1, total: 10 } },
        },
      },
    });
    renderWithProviders(<OutreachSettingsPage />);

    expect(await screen.findByText(/7 sent, 0 failed, 2 stuck, 1 dismissed,/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Problems list" })).toHaveAttribute("href", "/system-status/health");
    expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
  });
});

describe("failed loads", () => {
  it("shows the templates error with Retry, and no form or Save, until the templates load", async () => {
    router({ "/api/outreach/status": { body: EMPTY_STATUS } });
    renderWithProviders(<OutreachSettingsPage />);

    expect(await screen.findByText("Couldn't load the outreach templates")).toBeInTheDocument();
    expect(screen.queryByLabelText("Subject")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save templates" })).not.toBeInTheDocument();

    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByDisplayValue("Time to renew")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save templates" })).toBeInTheDocument();
  });

  it("offers no new send while the send status is unknown, and Retry recovers", async () => {
    router({ "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } } });
    renderWithProviders(<OutreachSettingsPage />);

    expect(await screen.findByText("Couldn't load the send status")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send Opening-of-renewals campaign" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send Reminder campaign" })).not.toBeInTheDocument();

    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Send Opening-of-renewals campaign" })).toBeInTheDocument();
  });

  it("holds the form and the send buttons until this visit's own reads answer, even with older reads cached", async () => {
    router({
      "/api/settings/outreach": { body: { settings: SETTINGS, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    const earlier = renderWithProviders(<OutreachSettingsPage />);
    await screen.findByDisplayValue("Time to renew");
    earlier.unmount();

    const answer = router({
      "/api/settings/outreach": { body: { settings: { ...SETTINGS, outreachOpeningSubject: "Newer subject" }, nextDeadline: "2026-08-01" } },
      "/api/outreach/status": { body: EMPTY_STATUS },
    });
    const held: Array<() => void> = [];
    let released = false;
    global.fetch = jest.fn((input: RequestInfo | URL, init?: RequestInit) => released
      ? answer(input, init)
      : new Promise<Response>((resolve) => { held.push(() => resolve(answer(input, init))); })) as unknown as typeof fetch;
    renderWithProviders(<OutreachSettingsPage />);

    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByDisplayValue("Time to renew")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save templates" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send Opening-of-renewals campaign" })).not.toBeInTheDocument();

    released = true;
    held.forEach((release) => release());
    expect(await screen.findByDisplayValue("Newer subject")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Send Opening-of-renewals campaign" })).toBeInTheDocument();
  });
});
