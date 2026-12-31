/* eslint-disable @typescript-eslint/no-require-imports -- jest.mock factories are hoisted above imports */
import { fireEvent, screen, waitFor } from "@testing-library/react";
jest.mock("next/navigation", () => require("@/test-helpers/rtl").navMock());
jest.mock("next-auth/react", () => require("@/test-helpers/rtl").authMock());
jest.mock("@mantine/notifications", () => ({ notifications: { show: jest.fn(), update: jest.fn(), hide: jest.fn() } }));
import { notifications } from "@mantine/notifications";
import { mockFetchJson, renderWithProviders, resetRtl, resolvedParams, setSession, setShopifyStoreDomain } from "@/test-helpers/rtl";
import ProgramEnrollmentPage from "../page";

const ME = 101;
const LEAD_PAYS = "A household lead must pay for this place";
const HELD = "Your place is held. A household lead needs to pay for it.";

/** A birth date ten days past the birthday that made them `age`. */
function bornFor(age: number): string {
    const d = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    d.setUTCFullYear(d.getUTCFullYear() - age);
    return d.toISOString().slice(0, 10);
}

/** Opens a priced program as a member who isn't a lead; `status` is their place, unset before they claim one. */
function openAs(age: object, status?: string, program: object = {}) {
    let own = status;
    const fetchMock = mockFetchJson({
        "/api/programs/10/participants": () => { own = "PENDING"; return { enrollment: { status: "PENDING" } }; },
        "/api/programs/10/discount-code": { code: null, signature: "sig" },
        "/api/programs/10/request-payment-plan": { success: true },
        "/api/household/intake": { hasEmergencyContact: true },
        "/api/household": { household: { householdMembers: [
            { id: 100, name: "Jamie Guardian", isHouseholdLead: true },
            { id: ME, name: "Sam Member", dateOfBirth: null, isDeclaredAdult: false, ageToCome: null, isHouseholdLead: false, ...age },
        ] } },
        "/api/programs/10": () => ({
            id: 10, name: "Robotics Club", startAt: "2099-06-01", endAt: "2099-12-31", phase: "UPCOMING", enrollmentStatus: "OPEN", enrollmentClosedBy: null,
            leadMentorId: 5, maxParticipants: null, minAge: null, maxAge: null, orgMemberOnly: false,
            orgMemberPriceCents: 4000, nonOrgMemberPriceCents: 5000, shopifyVariantId: "gid://variant",
            participants: own ? [{ personId: ME, status: own, person: { name: "Sam Member", householdId: 7 } }] : [],
            ...program,
        }),
    });
    renderWithProviders(<ProgramEnrollmentPage params={resolvedParams({ id: "10" })} />);
    return fetchMock;
}

const checkouts = (fetchMock: ReturnType<typeof openAs>) => fetchMock.mock.calls.filter(([url]) => String(url).includes("/discount-code"));
const said = (message: string) => waitFor(() => expect(notifications.show).toHaveBeenCalledWith(expect.objectContaining({ message })));

beforeEach(() => {
    resetRtl();
    (notifications.show as jest.Mock).mockClear();
    setSession({ id: ME, ageBand: "adult", householdId: 7, householdLead: false });
    setShopifyStoreDomain("shop.example.com");
});

const TOO_YOUNG: [string, object][] = [
    ["18", { dateOfBirth: bornFor(18) }],
    ["24", { dateOfBirth: bornFor(24) }],
    ["an adult whose exact age is to come", { ageToCome: "ADULT" }],
];
const OLD_ENOUGH: [string, object][] = [
    ["25", { dateOfBirth: bornFor(25) }],
    ["declared over 25", { isDeclaredAdult: true }],
];

describe("a member who isn't a household lead, on a priced program", () => {
    it.each(TOO_YOUNG)("claims a place and is told a lead pays: %s", async (_who, age) => {
        const fetchMock = openAs(age);
        fireEvent.click(await screen.findByRole("button", { name: "Enroll" }));
        fireEvent.click(await screen.findByLabelText("Sam Member"));
        expect(screen.queryByRole("button", { name: "Pay on Shopify" })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Complete Enrollment" }));

        await said(HELD);
        expect(checkouts(fetchMock)).toHaveLength(0);
        // The held place reads as the lead's to pay on this same visit.
        expect(await screen.findByText(`(${LEAD_PAYS})`)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Complete Enrollment" })).toBeDisabled();
    });

    it.each(TOO_YOUNG)("comes back to an unpaid place they can't pay for, and may still ask for a payment plan: %s", async (_who, age) => {
        const fetchMock = openAs(age, "PENDING");
        expect(await screen.findByText(new RegExp(`Enrolled, not paid yet\\. ${LEAD_PAYS}`))).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Pay now" })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Continue enrollment" }));
        fireEvent.click(await screen.findByLabelText("Sam Member"));
        expect(screen.getByText(`(${LEAD_PAYS})`)).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Pay on Shopify" })).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Complete Enrollment" })).toBeDisabled();

        fireEvent.click(screen.getByRole("button", { name: /request a scholarship or payment plan/i }));
        fireEvent.click(await screen.findByRole("radio", { name: /^Payment plan$/ }));
        fireEvent.click(screen.getByRole("button", { name: /^Send request$/ }));
        await said("Requested! Please check your email for communication from the Scholarship Review Team.");
        expect(checkouts(fetchMock)).toHaveLength(0);
    });

    it.each(OLD_ENOUGH)("claims a place and goes to checkout: %s", async (_who, age) => {
        const fetchMock = openAs(age);
        fireEvent.click(await screen.findByRole("button", { name: "Enroll" }));
        fireEvent.click(await screen.findByLabelText("Sam Member"));
        fireEvent.click(screen.getByRole("button", { name: "Pay on Shopify" }));

        expect(await screen.findByText("Redirecting to Shopify for secure payment...")).toBeInTheDocument();
        expect(JSON.parse(String(checkouts(fetchMock)[0][1]?.body))).toEqual({ personIds: [ME] });
    });

    it.each(OLD_ENOUGH)("comes back and pays for their unpaid place: %s", async (_who, age) => {
        const fetchMock = openAs(age, "PENDING");
        fireEvent.click(await screen.findByRole("button", { name: "Pay now" }));
        fireEvent.click(await screen.findByLabelText("Sam Member"));
        expect(screen.getByText("(Not paid yet — select to pay now)")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Pay on Shopify" }));

        expect(await screen.findByText("Redirecting to Shopify for secure payment...")).toBeInTheDocument();
        expect(JSON.parse(String(checkouts(fetchMock)[0][1]?.body))).toEqual({ personIds: [ME] });
    });

    const ENDED = { phase: "FINISHED", enrollmentStatus: "CLOSED", enrollmentClosedBy: "SALE_ENDED" };

    it.each(TOO_YOUNG)("is told a lead must pay for an unpaid place once the program has ended: %s", async (_who, age) => {
        openAs(age, "PENDING", ENDED);
        expect(await screen.findByText(/This program has ended\. A household lead must pay for this place, and can ask the board how\./)).toBeInTheDocument();
        expect(screen.queryByText(/ask the board about payment/)).not.toBeInTheDocument();
    });

    it.each(OLD_ENOUGH)("is sent to the board about their unpaid place once the program has ended: %s", async (_who, age) => {
        openAs(age, "PENDING", ENDED);
        expect(await screen.findByText(/This program has ended; ask the board about payment\./)).toBeInTheDocument();
        expect(screen.queryByText(/household lead must pay/)).not.toBeInTheDocument();
    });

    it("is told before confirming a reservation that a lead pays, when under 25", async () => {
        openAs({ dateOfBirth: bornFor(20) }, "RESERVED");
        expect(await screen.findByText(/Confirming means a household lead will pay for the place/)).toBeInTheDocument();
    });
});
