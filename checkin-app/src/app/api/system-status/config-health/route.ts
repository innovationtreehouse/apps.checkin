import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { apiError } from "@/lib/api-response";
import prisma from "@/lib/prisma";
import { emailAddressChecks, emailFromCheck, getConfigHealth, REQUIRED_EMAIL_SELECT } from "@/lib/configHealth";
import { getCronJobStatuses } from "@/lib/cronRuns";
import { getProblems } from "@/lib/problems";
import { agreementVersionChecks } from "@/lib/membership/agreementFileCheck";
import { getQuickBooksHealth } from "@/lib/quickbooks/health";
import { getReceiptMailboxHealth } from "@/lib/receipt/mailboxHealth";
import { getShopifyScopeHealth } from "@/lib/shopify/accessScopes";
import { leaderlessProgramsCheck } from "@/lib/programs/leaderlessCheck";
import { statusValuesCheck } from "@/lib/statusValuesCheck";
import { noAgeCheck } from "@/lib/person/noAgeCheck";
import { brokenHouseholdsCheck } from "@/lib/household/brokenCheck";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

export const dynamic = "force-dynamic";

/**
 * GET /api/system-status/config-health — the "is the infrastructure wired and alive"
 * payload for the System Status page. Admins + board only; returns booleans, timestamps
 * and human detail, never secret values.
 *
 * Two halves, both feeding the same red nav badge via /api/nav/todo-counts (which reads
 * only the counts; this is the detail view):
 *   - `checks`   — static env/config presence (lib/configHealth.ts), the Settings → Email addresses and From, then
 *                  the receipt mailbox and QuickBooks rows (lib/receipt/mailboxHealth.ts,
 *                  lib/quickbooks/health.ts), the Shopify app's permissions (lib/shopify/accessScopes.ts) and one row per agreement's versions
 *                  (lib/membership/agreementFileCheck.ts) and the count of programs and sessions with no
 *                  leader (lib/programs/leaderlessCheck.ts) and the status values outside their allowed sets
 *                  (lib/statusValuesCheck.ts) and the count of people with no age on file
 *                  (lib/person/noAgeCheck.ts) and the households with members but no lead
 *                  (lib/household/brokenCheck.ts), which read live and so stay off the badge.
 *   - `cronJobs` — last successful run per cron sweep (lib/cronRuns.ts). Rides on this
 *                  route rather than its own: same page, same gate, same question, and a
 *                  new registered route would need its registry entry landed separately.
 *   - `problems` — the receipt flow's stuck items, oldest first, the libraries' own lines
 *                  (counts only), and any library whose items could not be read
 *                  (lib/problems.ts), with its page-only lines. Rides here for the same reason.
 */
export const GET = withAuth({}, async (_req, auth) => {
    if (!hasAnyRole(auth.user, SYSADMIN_OR_BOARD)) return apiError("Forbidden", 403);
    const [settings, fromAddress, quickBooks, mailbox, shopifyScopes, agreementVersions, leaderless, statusValues, noAge, broken, cronJobs, problems] = await Promise.all([
        prisma.boardSettings.findUnique({ where: { id: 1 }, select: REQUIRED_EMAIL_SELECT }),
        emailFromCheck(),
        getQuickBooksHealth(),
        getReceiptMailboxHealth(),
        getShopifyScopeHealth(),
        agreementVersionChecks(),
        leaderlessProgramsCheck(),
        statusValuesCheck(),
        noAgeCheck(),
        brokenHouseholdsCheck(),
        getCronJobStatuses(),
        getProblems(new Date(), { forPage: true }),
    ]);
    return NextResponse.json({ checks: [...getConfigHealth(), ...emailAddressChecks(settings), fromAddress, ...mailbox, ...quickBooks, ...shopifyScopes, ...agreementVersions, leaderless, statusValues, noAge, broken], cronJobs, problems });
});
