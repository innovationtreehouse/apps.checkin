import { WAIT_WARNING_DAYS, type WaitingToPost } from "@checkin/quickbooks";
import { getOrg } from "@/lib/components/host";
import { POSTING_LANES, type PostingLane } from "@/lib/finance/postingRuns";

const DAY_MS = 86_400_000;

// A lane whose library has no database here has nothing waiting; each library loads only when used.
const WAITING: Record<PostingLane, (orgId: string) => Promise<WaitingToPost[]>> = {
    expense: async (orgId) => (process.env.EXPENSE_DATABASE_URL ? (await import("@checkin/expense")).expenseWaitingToPost(orgId) : []),
    "in-kind": async (orgId) => (process.env.BULK_DONATION_DATABASE_URL ? (await import("@checkin/bulk-donation")).inKindWaitingToPost(orgId) : []),
    income: async (orgId) => (process.env.INCOME_DATABASE_URL ? (await import("@checkin/income")).incomeWaitingToPost(orgId) : []),
};

async function thresholdDays(orgId: string): Promise<number> {
    if (!process.env.EXPENSE_DATABASE_URL) return WAIT_WARNING_DAYS;
    return (await (await import("@checkin/expense")).getExpenseSettings(orgId)).qbWaitWarningDays;
}

export interface AgedRecord extends WaitingToPost {
    lane: PostingLane;
    /** Whole days since the record became ready to post. */
    ageDays: number;
}

export interface PostingAging {
    thresholdDays: number;
    /** Records waiting longer than the threshold, oldest first. */
    aged: AgedRecord[];
}

/** The records every lane has left waiting to post longer than the org's warning threshold, from the expense settings. */
export async function postingAging(now = new Date()): Promise<PostingAging> {
    const orgId = (await getOrg()).id;
    const [days, lanes] = await Promise.all([
        thresholdDays(orgId),
        Promise.all(POSTING_LANES.map(async (lane) => (await WAITING[lane](orgId)).map((r) => ({ ...r, lane })))),
    ]);
    const waitedMs = (r: WaitingToPost) => now.getTime() - r.readyAt.getTime();
    const aged = lanes
        .flat()
        .filter((r) => waitedMs(r) > days * DAY_MS)
        .sort((a, b) => a.readyAt.getTime() - b.readyAt.getTime())
        .map((r) => ({ ...r, ageDays: Math.floor(waitedMs(r) / DAY_MS) }));
    return { thresholdDays: days, aged };
}
