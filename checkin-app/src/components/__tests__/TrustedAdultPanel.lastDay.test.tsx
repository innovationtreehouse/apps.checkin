import { screen } from "@testing-library/react";
import { renderWithProviders, mockFetchJson, resetRtl } from "@/test-helpers/rtl";
import TrustedAdultPanel from "../TrustedAdultPanel";

beforeEach(() => resetRtl());
afterEach(() => jest.useRealTimers());

// 10:00 on 10 March 2027 in Chicago.
const reviewBy = "2027-03-10T16:00:00.000Z";

it.each([
    ["shows the approval in force late on its last day", "2027-03-11T05:30:00.000Z", "Approved"],
    ["shows it expired once that day ends", "2027-03-11T06:00:00.000Z", "Expired"],
])("%s", async (_label, now, badge) => {
    jest.useFakeTimers({ now: new Date(now), advanceTimers: true });
    mockFetchJson({
        "/api/trusted-adults/mine": {
            trustedAdults: [{
                id: 1, trustedAdultName: "Jane Doe", trustedAdultPhone: "555-010-0000", trustedAdultEmail: null,
                familyContext: "Aunt.", createdAt: "2026-03-10T16:00:00.000Z",
                reviews: [{
                    id: 1, kind: "INITIAL", status: "APPROVED", sharedNote: null, effectiveFrom: null, reviewBy,
                    proposedName: null, proposedPhone: null, proposedEmail: null, proposedContext: null, createdAt: "2026-03-10T16:00:00.000Z",
                }],
            }],
        },
    });
    renderWithProviders(<TrustedAdultPanel />);

    expect(await screen.findByText(badge)).toBeInTheDocument();
    expect(screen.queryAllByText(/Valid until 2027-03-10/)).toHaveLength(badge === "Approved" ? 1 : 0);
});
