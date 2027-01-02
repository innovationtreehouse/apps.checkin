import { screen, fireEvent } from "@testing-library/react";
import { renderWithProviders, resetRtl, setShopifyStoreDomain } from "@/test-helpers/rtl";
import { PaymentProblemsTable } from "../PaymentProblemsTable";
import { OWN_HOUSEHOLD_PROBLEM_MESSAGE } from "@/lib/finance/ownHouseholdProblemMessage";
import type { PaymentException } from "../payments";

const base: PaymentException = {
    id: 1,
    kind: "UNMATCHED_ORDER",
    severity: "WARN",
    status: "OPEN",
    shopifyOrderId: "5551042",
    processId: null,
    programId: null,
    personId: null,
    detectedAt: "2026-11-30T10:00:00.000Z",
    familyName: "Rivera",
    familyEmail: "pat@example.com",
    programName: null,
    orderName: "#1042",
    reason: "The order has no checkout signature: it was bought straight from the store.",
    reasonAsOfNow: false,
    order: {
        customerEmail: "buyer@example.com",
        processedAt: "2026-11-30T09:00:00.000Z",
        attributes: [{ key: "Program_ID", value: "12" }, { key: "CheckMeIn_Checkout_Sig", value: null }],
        lines: [{ title: "Robotics Fall", quantity: 2, currentQuantity: 1, variantId: "555", sellsAs: "Robotics" }],
        relatedOrders: [{ legacyId: "5551038", name: "#1038", processedAt: null, financialStatus: "PAID", totalCents: 5000, totalRefundedCents: 0, cancelledAt: null, sameEmail: true, sameVariant: true }],
    },
    live: { financialStatus: "PAID", totalCents: 5000, totalRefundedCents: 0, cancelledAt: null },
    ownHousehold: false,
};

afterEach(() => resetRtl());

describe("PaymentProblemsTable", () => {
    it("titles each kind in plain words and shows its reason", () => {
        renderWithProviders(<PaymentProblemsTable rows={[base, { ...base, id: 2, kind: "DUPLICATE_PAYMENT", reason: "Seat already paid on #1038 for Ava; this order's 1 seat is unused.", reasonAsOfNow: true }]} busyId={null} actions={null} />);
        expect(screen.getByText("Order matches nothing")).toBeInTheDocument();
        expect(screen.getByText("Seat paid twice")).toBeInTheDocument();
        expect(screen.queryByText(/UNMATCHED/)).not.toBeInTheDocument();
        expect(screen.getByText(/bought straight from the store/)).toBeInTheDocument();
        expect(screen.getByText(/Seat already paid on #1038 for Ava/)).toBeInTheDocument();
        expect(screen.getAllByText("(as of now)")).toHaveLength(1);
    });

    it("names the order and links it to Shopify admin", () => {
        setShopifyStoreDomain("shop.example.com");
        renderWithProviders(<PaymentProblemsTable rows={[base]} busyId={null} actions={null} />);
        expect(screen.getByRole("link", { name: "#1042" })).toHaveAttribute("href", "https://shop.example.com/admin/orders/5551042");
    });

    it("names the order without a link when the store is unknown", () => {
        renderWithProviders(<PaymentProblemsTable rows={[base]} busyId={null} actions={null} />);
        expect(screen.getByText("#1042")).toBeInTheDocument();
        expect(screen.queryByRole("link", { name: "#1042" })).not.toBeInTheDocument();
    });

    it("opens the order's details: lines, attributes with the signature only as present, buyer and related orders", () => {
        renderWithProviders(<PaymentProblemsTable rows={[base]} busyId={null} actions={null} />);
        expect(screen.queryByText("Robotics Fall")).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Show order details" }));
        expect(screen.getByText("Robotics Fall")).toBeInTheDocument();
        expect(screen.getByText("sells as Robotics")).toBeInTheDocument();
        expect(screen.getByText(/\(of 2 bought\)/)).toBeInTheDocument();
        expect(screen.getByText(/buyer@example.com/)).toBeInTheDocument();
        expect(screen.getByText(/Program_ID:/)).toHaveTextContent("Program_ID: 12");
        expect(screen.getByText(/CheckMeIn_Checkout_Sig:/)).toHaveTextContent("CheckMeIn_Checkout_Sig: present");
        expect(screen.getByText(/Membership_Process_ID:/)).toHaveTextContent("Membership_Process_ID: absent");
        expect(screen.getByText("#1038")).toBeInTheDocument();
        expect(screen.getByText("same buyer, same product")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Hide order details" }));
        expect(screen.queryByText("Robotics Fall")).not.toBeInTheDocument();
    });

    it("offers Record dispute won on a chargeback only", () => {
        const actions = { onClaim: jest.fn(), onUnclaim: jest.fn(), onResolve: jest.fn(), onDisputeWon: jest.fn() };
        const chargeback: PaymentException = { ...base, id: 2, kind: "CHARGEBACK" };
        renderWithProviders(<PaymentProblemsTable rows={[base, chargeback]} busyId={null} actions={actions} />);
        const buttons = screen.getAllByRole("button", { name: "Record dispute won" });
        expect(buttons).toHaveLength(1);
        fireEvent.click(buttons[0]);
        expect(actions.onDisputeWon).toHaveBeenCalledWith(chargeback);
    });

    it("shows who claimed a problem and offers Unclaim in place of Claim", () => {
        const actions = { onClaim: jest.fn(), onUnclaim: jest.fn(), onResolve: jest.fn(), onDisputeWon: jest.fn() };
        const claimed: PaymentException = { ...base, id: 2, status: "ACKNOWLEDGED", claimedByName: "Sam Lee", claimedAt: "2026-12-01T10:00:00.000Z" };
        renderWithProviders(<PaymentProblemsTable rows={[base, claimed]} busyId={null} actions={actions} />);
        expect(screen.getByText("Not claimed")).toBeInTheDocument();
        expect(screen.getByText("Claimed by Sam Lee")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Claim" }));
        expect(actions.onClaim).toHaveBeenCalledWith(1);
        fireEvent.click(screen.getByRole("button", { name: "Unclaim" }));
        expect(actions.onUnclaim).toHaveBeenCalledWith(2);
        expect(screen.getAllByRole("button", { name: "Mark as handled" })).toHaveLength(2);
    });

    describe("a problem about the viewer's own household", () => {
        const ACTIONS = ["Claim", "Unclaim", "Mark as handled", "Record dispute won"];
        const rowsWith = (ownHousehold: boolean | null): PaymentException[] => [
            { ...base, kind: "CHARGEBACK", ownHousehold },
            { ...base, id: 2, status: "ACKNOWLEDGED", ownHousehold },
        ];
        const actions = { onClaim: jest.fn(), onUnclaim: jest.fn(), onResolve: jest.fn(), onDisputeWon: jest.fn() };

        it("turns the action buttons off and says why", () => {
            renderWithProviders(<PaymentProblemsTable rows={rowsWith(true)} busyId={null} actions={actions} />);
            for (const name of ACTIONS) {
                for (const button of screen.getAllByRole("button", { name })) expect(button).toBeDisabled();
            }
            expect(screen.getAllByText(OWN_HOUSEHOLD_PROBLEM_MESSAGE)).toHaveLength(2);
        });

        it.each([false, null])("leaves the buttons on when ownHousehold is %s", (ownHousehold) => {
            renderWithProviders(<PaymentProblemsTable rows={rowsWith(ownHousehold)} busyId={null} actions={actions} />);
            for (const name of ACTIONS) {
                for (const button of screen.getAllByRole("button", { name })) expect(button).toBeEnabled();
            }
            expect(screen.queryByText(OWN_HOUSEHOLD_PROBLEM_MESSAGE)).not.toBeInTheDocument();
        });

        it("shows a viewer who can't act neither buttons nor the sentence", () => {
            renderWithProviders(<PaymentProblemsTable rows={rowsWith(true)} busyId={null} actions={null} />);
            expect(screen.queryByRole("button", { name: "Mark as handled" })).not.toBeInTheDocument();
            expect(screen.queryByText(OWN_HOUSEHOLD_PROBLEM_MESSAGE)).not.toBeInTheDocument();
        });
    });

    it("shows a claimed problem with no recorded claimer as claimed", () => {
        renderWithProviders(<PaymentProblemsTable rows={[{ ...base, status: "ACKNOWLEDGED" }]} busyId={null} actions={null} />);
        expect(screen.getByText("Claimed")).toBeInTheDocument();
    });

    it("offers no details for a row with no order panel", () => {
        renderWithProviders(<PaymentProblemsTable rows={[{ ...base, shopifyOrderId: null, orderName: null, order: null, live: null }]} busyId={null} actions={null} />);
        expect(screen.queryByRole("button", { name: "Show order details" })).not.toBeInTheDocument();
        expect(screen.getByText("No order")).toBeInTheDocument();
    });
});
