import type { PrismaClient } from "@/generated/prisma/client";
import { applicationTracks } from "@/test-helpers/applicationTracks";

/** The two shapes of a rejection the Board has not decided: the review still blocked, or sent back for two new approvals. */
export const UNDECIDED_REJECTIONS = ["blocked", "sent back"] as const;
export type UndecidedRejection = (typeof UNDECIDED_REJECTIONS)[number];

/** The audit row a Board reset of a blocked review leaves, which marks that review sent back. */
export const SENT_BACK_AUDIT = {
    oldData: { status: "BLOCKED" },
    newData: { status: "PENDING_BG_REVIEW", action: "board reset" },
};

/** Gives `personId` a check review holding an undecided rejection. Pass `fixtureClient`. */
export async function giveUndecidedRejection(client: Pick<PrismaClient, "orgMembershipProcess" | "auditLog">, personId: number, rejection: UndecidedRejection): Promise<void> {
    const { id } = await client.orgMembershipProcess.create({
        data: {
            kind: "PERSON_BG",
            ...applicationTracks("PERSON_BG", rejection === "blocked" ? "BLOCKED" : "PENDING_BG_REVIEW"),
            subjectPersonId: personId,
            bgConsentAt: new Date(),
        },
    });
    if (rejection === "sent back") {
        await client.auditLog.create({ data: { actorId: personId, action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: id, ...SENT_BACK_AUDIT } });
    }
}
