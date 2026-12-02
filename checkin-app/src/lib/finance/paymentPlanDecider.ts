import type { NextRequest, NextResponse } from "next/server";
import { withAuth, type SessionAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";

/**
 * Wraps a route that decides a family's scholarship or payment-plan request, on a
 * program place or on membership. Only a finance holder decides; a Board member
 * who is not finance is refused. The route still refuses the decider's own household.
 */
export function withPaymentPlanDecider(handler: (req: NextRequest, auth: SessionAuth) => Promise<NextResponse>) {
    return withAuth({}, async (req, auth) => (auth.user.isFinance === true ? handler(req, auth) : apiError("Forbidden", 403)));
}
