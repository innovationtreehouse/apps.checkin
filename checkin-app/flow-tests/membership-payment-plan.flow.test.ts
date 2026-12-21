/**
 * @jest-environment node
 */
/**
 * Flow test for asking for a payment plan on a membership application, driven over HTTP
 * against a running dev server with a fresh seed.
 *
 * Journey: the household lead's application reaches PENDING_PAYMENT (the Board's manual
 * mark stands in for the Zoho signature) → a non-lead adult of the household is refused
 * the request → the lead asks for a payment plan → the application shows it as requested,
 * still awaiting payment, and it sits in finance's membership payment-plan queue.
 *
 * Personas: household.lead@example.com (lead of the seeded non-member "Lead Family"),
 * household.partner@example.com (non-lead adult in the same household),
 * boardmember@example.com (sysadmin + board) and finance@example.com (finance).
 */

import { loginAs, api } from "./helpers";

type State = { process: { id: number; status: string; isPaymentPlanRequested?: boolean } | null };
type Queue = { OrgMembershipProcess: { id: number; scholarshipRequestKind: string | null }[] };

describe("flow: a household lead asks for a membership payment plan", () => {
    it("the lead's request reaches finance's queue; a non-lead adult is refused", async () => {
        const lead = await loginAs("household.lead@example.com");
        const partner = await loginAs("household.partner@example.com");
        const board = await loginAs("boardmember@example.com");
        const finance = await loginAs("finance@example.com");

        const start = await api(lead, "/api/membership", { method: "POST" });
        expect([200, 201]).toContain(start.status);
        const save = await api(lead, "/api/membership/intake", {
            method: "PATCH",
            body: JSON.stringify({
                household: { line1: "1 Flow Test Road", city: "Austin", state: "TX", postalCode: "78701", emergencyContactName: "Pat Outside", emergencyContactPhone: "555-987-6543" },
                primaryParent: { name: "Lead Family Lead" },
            }),
        });
        expect(save.status).toBe(200);
        expect((await api(lead, "/api/membership/intake/submit", { method: "POST" })).status).toBe(200);

        const submitted = await api<State>(lead, "/api/membership");
        expect(submitted.json.process?.status).toBe("PENDING_EXTERNAL_ACTION");
        const processId = submitted.json.process!.id;

        const signed = await api(board, "/api/membership-ops/applications/external", { method: "POST", body: JSON.stringify({ processId, action: "mark-contract" }) });
        expect(signed.status).toBe(200);
        const started = await api(lead, "/api/membership/check-started", { method: "POST", body: JSON.stringify({ personId: lead.personaId }) });
        expect(started.status).toBe(200);

        const awaiting = await api<State>(lead, "/api/membership");
        expect(awaiting.json.process).toMatchObject({ id: processId, status: "PENDING_PAYMENT", isPaymentPlanRequested: false });

        const request = { method: "POST", body: JSON.stringify({ processId, kind: "PAYMENT_PLAN" }) };
        expect((await api(partner, "/api/membership/request-payment-plan", request)).status).toBe(403);

        const asked = await api(lead, "/api/membership/request-payment-plan", request);
        expect(asked.status).toBe(200);
        expect(asked.json).toEqual({ success: true });

        const requested = await api<State>(lead, "/api/membership");
        expect(requested.json.process).toMatchObject({ id: processId, status: "PENDING_PAYMENT", isPaymentPlanRequested: true });

        const queue = await api<Queue>(finance, "/api/finance-ops/membership-payment-plans");
        expect(queue.status).toBe(200);
        expect(queue.json.OrgMembershipProcess.find((r) => r.id === processId)).toMatchObject({ scholarshipRequestKind: "PAYMENT_PLAN" });
    }, 60_000);
});
