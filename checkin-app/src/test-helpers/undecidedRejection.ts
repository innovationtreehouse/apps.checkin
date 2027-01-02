import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { applicationTracks } from "@/test-helpers/applicationTracks";

/** The two shapes of a rejection the Board has not decided: the review still blocked, or sent back for two new approvals. */
export const UNDECIDED_REJECTIONS = ["blocked", "sent back"] as const;
export type UndecidedRejection = (typeof UNDECIDED_REJECTIONS)[number];

/** The audit row a Board reset of a blocked review leaves, which marks that review sent back. */
export const SENT_BACK_AUDIT = {
    oldData: { status: "BLOCKED" },
    newData: { status: "PENDING_BG_REVIEW", action: "board reset" },
};

/** The `data` of a check review for `personId` holding an undecided rejection. Write it through `fixtureClient`. */
export function undecidedRejectionReview(personId: number, rejection: UndecidedRejection): Prisma.OrgMembershipProcessUncheckedCreateInput {
    return {
        kind: "PERSON_BG",
        ...applicationTracks("PERSON_BG", rejection === "blocked" ? "BLOCKED" : "PENDING_BG_REVIEW"),
        subjectPersonId: personId,
        bgConsentAt: new Date(),
    };
}

/** Records the Board reset that marks review `reviewId` sent back. */
export async function recordSentBack(client: Pick<PrismaClient, "auditLog">, reviewId: number, actorId: number): Promise<void> {
    await client.auditLog.create({ data: { actorId, action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: reviewId, ...SENT_BACK_AUDIT } });
}
