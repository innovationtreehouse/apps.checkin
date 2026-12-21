jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));

import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { mockFetchJson, renderWithProviders, resetRtl } from "@/test-helpers/rtl";
import ReceiptAddresses from "../ReceiptAddresses";

beforeEach(() => resetRtl());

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

    it("removes an address", async () => {
        const fetchMock = mockFetchJson({ "/api/household/mail-aliases": [{ id: 1, address: "pat.home@example.com", approvedAt: null }] });
        renderWithProviders(<ReceiptAddresses />);
        fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
        await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/household/mail-aliases/1", expect.objectContaining({ method: "DELETE" })));
    });

    it("shows nothing to someone who is not a receipt submitter", async () => {
        const fetchMock = jest.fn(async () => ({ ok: false, status: 403, json: async () => ({ error: "Forbidden" }), text: async () => '{"error":"Forbidden"}' }) as Response);
        global.fetch = fetchMock as unknown as typeof fetch;
        renderWithProviders(<ReceiptAddresses />);
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
        expect(screen.queryByRole("button", { name: "Add" })).not.toBeInTheDocument();
        expect(screen.queryByText("Other addresses you email receipts from")).not.toBeInTheDocument();
    });
});
