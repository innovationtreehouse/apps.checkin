import { handler } from "@/security/handler";
import { membershipPaymentPlanHistory } from "@/lib/finance/paymentPlanHistory";
import { archivedParam, pageParam } from "@/lib/finance/paymentPlanHistoryPage";

// Read query params only through paymentPlanHistoryPage.ts: PAST_QUERY_KEYS is what the registry entry pins.
export const GET = handler("GET /api/finance-ops/membership-payment-plans/past", async ({ req }) => ({
    MembershipPaymentPlanDecision: await membershipPaymentPlanHistory(pageParam(req), archivedParam(req)),
}));
