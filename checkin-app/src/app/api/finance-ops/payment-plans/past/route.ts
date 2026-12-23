import { handler } from "@/security/handler";
import { programPaymentPlanHistory } from "@/lib/finance/paymentPlanHistory";
import { archivedParam, pageParam } from "@/lib/finance/paymentPlanHistoryPage";

// Read query params only through paymentPlanHistoryPage.ts: PAST_QUERY_KEYS is what the registry entry pins.
export const GET = handler("GET /api/finance-ops/payment-plans/past", async ({ req }) => ({
    ProgramPaymentPlanDecision: await programPaymentPlanHistory(pageParam(req), archivedParam(req)),
}));
