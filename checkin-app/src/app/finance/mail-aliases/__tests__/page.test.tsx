type Rtl = typeof import("@/test-helpers/rtl");
jest.mock("next/navigation", () => jest.requireActual<Rtl>("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => jest.requireActual<Rtl>("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { notifications } from "@mantine/notifications";
import { mockFetchJson, renderWithProviders, resetRtl, router, setSession } from "@/test-helpers/rtl";
import MailAliasesPage from "../page";

const ROUTE = "/api/finance/mail-aliases";
const alias = { id: 5, address: "old@example.com", approvedAt: null, person: { name: "Pat Lee", email: "pat@example.com" } };

beforeEach(() => resetRtl());

describe("mail aliases page", () => {
  it("re-reads the list after a write and keeps the same route", async () => {
    setSession({ id: 1, isFinance: true });
    const fetchMock = mockFetchJson({ [ROUTE]: { PersonMailAlias: [alias] } });
    renderWithProviders(<MailAliasesPage />);
    expect(await screen.findByText("old@example.com")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`${ROUTE}/5/approve`, expect.objectContaining({ method: "POST" })));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === ROUTE && !init?.method)).toHaveLength(2));
  });

  it.each([
    ["an approved", "2026-12-01T00:00:00.000Z", "Receipts emailed from old@example.com will no longer count as Pat Lee's."],
    ["a waiting", null, "This removes old@example.com, which is waiting to be approved for Pat Lee."],
  ])("asks before removing %s alias, and removes it only once confirmed", async (_case, approvedAt, loss) => {
    setSession({ id: 1, isFinance: true });
    const fetchMock = mockFetchJson({ [ROUTE]: { PersonMailAlias: [{ ...alias, approvedAt }] } });
    renderWithProviders(<MailAliasesPage />);
    const deletes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => url);

    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this mail alias?" });
    expect(dialog).toHaveTextContent(loss);
    expect(deletes()).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(deletes()).toEqual([`${ROUTE}/5`]));
  });

  it("shows the failure, not an empty list, when the load fails", async () => {
    setSession({ id: 1, isFinance: true });
    mockFetchJson({});
    renderWithProviders(<MailAliasesPage />);

    expect(await screen.findByText("Couldn't load mail aliases")).toBeInTheDocument();
    expect(screen.queryByText("No aliases yet.")).not.toBeInTheDocument();
  });

  it("shows why an alias was refused and keeps what was typed", async () => {
    setSession({ id: 1, isFinance: true });
    const answer = mockFetchJson({ [ROUTE]: { PersonMailAlias: [] } });
    const refusal = { error: "That address already belongs to someone" };
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? ({ ok: false, status: 409, json: async () => refusal, text: async () => JSON.stringify(refusal) }) as Response
        : answer(input, init),
    ) as unknown as typeof fetch;
    renderWithProviders(<MailAliasesPage />);

    fireEvent.change(await screen.findByLabelText(/Person's sign-in email/), { target: { value: "pat@example.com" } });
    fireEvent.change(screen.getByLabelText(/Address to add/), { target: { value: "pat.home@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ color: "red", title: "Mail aliases", message: refusal.error })));
    expect(screen.getByLabelText(/Person's sign-in email/)).toHaveValue("pat@example.com");
    expect(screen.getByLabelText(/Address to add/)).toHaveValue("pat.home@example.com");
  });

  it("fetches nothing for anyone else", () => {
    setSession({ id: 2, isKeyholder: true });
    const fetchMock = mockFetchJson({});
    renderWithProviders(<MailAliasesPage />);

    expect(router.push).toHaveBeenCalledWith("/");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows an address the server would refuse on its box, and adds it once it is fixed", async () => {
    setSession({ id: 1, isFinance: true });
    const fetchMock = mockFetchJson({ [ROUTE]: { PersonMailAlias: [] } });
    renderWithProviders(<MailAliasesPage />);
    const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

    fireEvent.change(await screen.findByLabelText(/Person's sign-in email/), { target: { value: "pat@example.com" } });
    fireEvent.change(screen.getByLabelText(/Address to add/), { target: { value: "pat@localhost" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Invalid email format")).toBeInTheDocument();
    expect(posts()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText(/Address to add/), { target: { value: "pat.home@example.com" } });
    expect(screen.queryByText("Invalid email format")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({ personEmail: "pat@example.com", address: "pat.home@example.com" });
  });
});
