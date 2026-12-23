import type { Prisma } from "@/generated/prisma/client";
import type { AuthenticatedUser } from "@/types/auth";
import { isMembershipFeeSettled } from "@/lib/orgMembership";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

/**
 * The conditions a program must all meet to be listed for this viewer: empty for
 * sysadmins and the Board, and `undefined` is a signed-out visitor.
 */
export async function visibleProgramClauses(user: AuthenticatedUser | undefined): Promise<Prisma.ProgramWhereInput[]> {
    if (hasAnyRole(user, SYSADMIN_OR_BOARD)) return [];
    const clauses: Prisma.ProgramWhereInput[] = [];

    // A members-only program is hidden from non-members unless its leader opted
    // it into the public catalogue (publiclyVisible) — enrollment stays gated.
    // The membership fee is settled, not "is a member": a paid household awaiting
    // background clearance sees members-only programs too.
    if (!user || !(await isMembershipFeeSettled(user.id))) {
        clauses.push({ OR: [{ orgMemberOnly: false }, { publiclyVisible: true }] });
    }

    clauses.push(user
        ? { OR: [{ phase: { not: "PLANNING" } }, { leadMentorId: user.id }] }
        : { phase: { not: "PLANNING" } });
    return clauses;
}
