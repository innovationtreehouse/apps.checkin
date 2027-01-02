import { handler, unauthorized } from "@/security/handler";
import { listApproverOptions } from "@/lib/finance/budgetOwners";

export const dynamic = "force-dynamic";

export const GET = handler("GET /api/budget-owners/approver-options", async ({ auth }) => {
    if (auth.type !== "session") throw unauthorized();
    return { BudgetOwnerApproverOption: await listApproverOptions(auth.user.id) };
});
