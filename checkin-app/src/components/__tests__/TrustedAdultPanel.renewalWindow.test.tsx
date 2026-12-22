import { screen } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import TrustedAdultPanel from "../TrustedAdultPanel";

beforeEach(() => resetRtl());
afterEach(() => jest.useRealTimers());

// The approval's last day is 20 February 2027 in Chicago; the 30th day before is 21 January.
it.each([
    ["hides the renewal late on the 31st day before", "2027-01-21T05:59:00.000Z", 0],
    ["offers the renewal from the start of the 30th day before", "2027-01-21T06:00:00.000Z", 1],
])("%s", async (_label, now, buttons) => {
    jest.useFakeTimers({ now: new Date(now), advanceTimers: true });
    mockFetchJson({
        "/api/trusted-adults/mine": {
            trustedAdults: [{
                id: 1, trustedAdultName: "Jane Doe", trustedAdultPhone: "555-010-0000", trustedAdultEmail: null,
                familyContext: "Aunt.", createdAt: "2026-02-20T16:00:00.000Z",
                reviews: [{
                    id: 1, kind: "INITIAL", status: "APPROVED", sharedNote: null, effectiveFrom: null, reviewBy: "2027-02-20T16:00:00.000Z",
                    proposedName: null, proposedPhone: null, proposedEmail: null, proposedContext: null, createdAt: "2026-02-20T16:00:00.000Z",
                }],
            }],
        },
    });
    renderWithProviders(<TrustedAdultPanel />);

    expect(await screen.findByText(/Valid until 2027-02-20/)).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Resubmit (same info)" })).toHaveLength(buttons);
    expect(screen.queryAllByText(/expiring soon/)).toHaveLength(buttons);
});
