import { MAX_INT4 } from "@checkin/component-kit/int4";
import type { Prisma } from "@/generated/prisma/client";
import { selfGrantFinder, type GrantSubject, type SelfGrantRefusal } from "@/lib/membership/selfGrantGuard";
import { walkMergeChain } from "@/lib/person/mergeChain";
import prisma from "@/lib/prisma";
import { parseCheckinAccountIds } from "@/lib/shopify/accountIds";
import { orderAttr, type MirrorOrder } from "@/lib/shopifyRead/client";

/** What the check reads from a problem's membership process. */
export const PROBLEM_PROCESS_SELECT = {
    orgMembership: { select: { householdId: true } },
    subjectPersonId: true,
} satisfies Prisma.OrgMembershipProcessSelect;

/** A payment problem with the records that say who it is about. */
export type ProblemRecords = {
    personId: number | null;
    process: { orgMembership: { householdId: number } | null; subjectPersonId: number | null } | null;
    /** Null when the problem has no order, or the mirror doesn't hold it. */
    order: Pick<MirrorOrder, "customerEmail" | "noteAttributes"> | "unreadable" | null;
};

/** `ownHousehold` is null when the order couldn't be read and nothing else matched. */
export type OwnHouseholdResult =
    | { ownHousehold: true; refusal: SelfGrantRefusal }
    | { ownHousehold: false | null; refusal: null };

/**
 * A check of whether the viewer is, or shares a household with, anyone a problem
 * is about: its person, its membership process's household or background-check
 * subject, the order's payer (customer email), or the people the order names.
 * Looks up the viewer and the people behind `problems` once. Records nothing: the
 * caller that refuses an action writes the refusal's audit row.
 */
export async function ownHouseholdCheck(
    viewerId: number,
    problems: ProblemRecords[],
    attempted: Prisma.InputJsonObject = {},
): Promise<(problem: ProblemRecords) => Promise<OwnHouseholdResult>> {
    const findRefusal = await selfGrantFinder(prisma, viewerId);
    const households = await householdsOf(problems.flatMap(problemPersonIds));

    return async (problem) => {
        const subjects: GrantSubject[] = [];
        const { process, order } = problem;
        if (process?.orgMembership) subjects.push({ householdId: process.orgMembership.householdId });
        if (order !== null && order !== "unreadable" && order.customerEmail) subjects.push({ email: order.customerEmail });
        for (const personId of problemPersonIds(problem)) {
            const householdId = households.get(personId);
            subjects.push(...(householdId === undefined ? await mergeChainSubjects(personId) : [{ personId, householdId }]));
        }

        for (const subject of subjects) {
            const refusal = await findRefusal(subject, { table: "PaymentException", attempted });
            if (refusal) return { ownHousehold: true, refusal };
        }
        return { ownHousehold: order === "unreadable" ? null : false, refusal: null };
    };
}

/**
 * The people a problem names. It records one person; its order may name several children.
 * An order's attribute can hold a number no id column takes: it names nobody, and a query on it throws.
 */
function problemPersonIds({ personId, process, order }: ProblemRecords): number[] {
    const named = order === null || order === "unreadable" ? [] : parseCheckinAccountIds(orderAttr(order, "CheckMeIn_Account_ID") ?? "");
    return [...new Set([personId, process?.subjectPersonId ?? null, ...named].filter((id) => id !== null).filter((id) => Math.abs(id) <= MAX_INT4))];
}

/** The household of each id that has a Person row; a merged-away or unknown id is absent. */
async function householdsOf(personIds: number[]): Promise<Map<number, number | null>> {
    const ids = [...new Set(personIds)];
    if (ids.length === 0) return new Map();
    const people = await prisma.person.findMany({ where: { id: { in: ids } }, select: { id: true, householdId: true } });
    return new Map(people.map((p) => [p.id, p.householdId]));
}

/** The person plus every record it was merged into, so a merged-away id still resolves to its survivor's household. */
async function mergeChainSubjects(personId: number): Promise<GrantSubject[]> {
    const { chain } = await walkMergeChain(personId);
    return chain.map((step) => ({ personId: step.id, householdId: step.person?.householdId ?? null }));
}
