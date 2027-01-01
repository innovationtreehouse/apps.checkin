jest.mock("next-auth/react", () => jest.requireActual("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl, setSession } from "@/test-helpers/rtl";
import ReceiptAddresses from "../ReceiptAddresses";

beforeEach(() => {
    resetRtl();
    setSession({ id: 10, isActiveOrgMember: true, ageBand: "adult" });
});

describe("ReceiptAddresses", () => {
    it("lists the person's addresses, waiting and confirmed, and adds one", async () => {
        const fetchMock = mockFetchJson({
            "/api/household/mail-aliases": [
                { id: 1, address: "pat.home@example.com", approvedAt: null },
                { id: 2, address: "pat.work@example.com", approvedAt: "2026-12-01T00:00:00.000Z" },
            ],
        });
        renderWithProviders(<ReceiptAddresses />);
        expect(await screen.findByText("pat.home@example.com")).toBeInTheDocument();
        expect(screen.getByText("Waiting for finance")).toBeInTheDocument();
        expect(screen.getByText("Confirmed")).toBeInTheDocument();

        fireEvent.change(screen.getByLabelText("Add an address you email receipts from"), { target: { value: "pat.new@example.com" } });
        fireEvent.click(screen.getByRole("button", { name: "Add" }));
        await waitFor(() =>
            expect(fetchMock).toHaveBeenCalledWith("/api/household/mail-aliases", expect.objectContaining({ method: "POST", body: JSON.stringify({ address: "pat.new@example.com" }) })),
        );
    });

    it.each([
        ["a confirmed", "2026-12-01T00:00:00.000Z", "Receipts emailed from pat.home@example.com will no longer count as yours. You can add it again here, but finance would have to confirm it again first."],
        ["a waiting", null, "This removes pat.home@example.com before finance confirms it."],
    ])("asks before removing %s address, and removes it only once confirmed", async (_case, approvedAt, loss) => {
        const fetchMock = mockFetchJson({ "/api/household/mail-aliases": [{ id: 1, address: "pat.home@example.com", approvedAt }] });
        renderWithProviders(<ReceiptAddresses />);
        fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
        const dialog = await screen.findByRole("dialog", { name: "Remove this address?" });
        expect(dialog).toHaveTextContent(loss);
        expect(fetchMock).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: "DELETE" }));

        fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/household/mail-aliases/1", expect.objectContaining({ method: "DELETE" })));
    });

    it("asks for nothing and shows nothing to someone who may not submit receipts", async () => {
        setSession({ id: 10, isActiveOrgMember: false, ageBand: "adult" });
        const fetchMock = mockFetchJson({ "/api/household/mail-aliases": [] });
        renderWithProviders(<ReceiptAddresses />);
        await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(screen.queryByText("Other addresses you email receipts from")).not.toBeInTheDocument();
    });

    it("stays hidden when the server refuses a session that still says submitter", async () => {
        const fetchMock = jest.fn(async () => ({ ok: false, status: 403, json: async () => ({ error: "Forbidden" }), text: async () => '{"error":"Forbidden"}' }) as Response);
        global.fetch = fetchMock as unknown as typeof fetch;
        renderWithProviders(<ReceiptAddresses />);
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
        expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
        expect(screen.queryByText("Other addresses you email receipts from")).not.toBeInTheDocument();
    });

    it("shows an address the server would refuse on its box, and adds it once it is fixed", async () => {
        const fetchMock = mockFetchJson({ "/api/household/mail-aliases": [] });
        renderWithProviders(<ReceiptAddresses />);
        const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
        const box = await screen.findByLabelText("Add an address you email receipts from");
        fireEvent.change(box, { target: { value: "pat@localhost" } });
        fireEvent.click(screen.getByRole("button", { name: "Add" }));
        expect(await screen.findByText("Invalid email format")).toBeInTheDocument();
        expect(posts()).toHaveLength(0);

        fireEvent.change(box, { target: { value: "pat.new@example.com" } });
        expect(screen.queryByText("Invalid email format")).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Add" }));
        await waitFor(() => expect(posts()).toHaveLength(1));
    });
});
