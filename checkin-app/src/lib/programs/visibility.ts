import type { Prisma } from "@/generated/prisma/client";
import { isMembershipFeeSettled } from "@/lib/orgMembership";

/** Who is looking at the program list. `seesAll` is for sysadmins and the Board. */
export type ProgramViewer = { id: number; seesAll: boolean };

/**
 * The conditions a program must all meet to be listed for this viewer, empty for
 * one who sees all. An `undefined` viewer is a signed-out visitor.
 */
export async function visibleProgramClauses(viewer: ProgramViewer | undefined): Promise<Prisma.ProgramWhereInput[]> {
    if (viewer?.seesAll) return [];
    const clauses: Prisma.ProgramWhereInput[] = [];

    // A members-only program is hidden from non-members unless its leader opted
    // it into the public catalogue (publiclyVisible) — enrollment stays gated.
    // The membership fee is settled, not "is a member": a paid household awaiting
    // background clearance sees members-only programs too.
    if (!viewer || !(await isMembershipFeeSettled(viewer.id))) {
        clauses.push({ OR: [{ orgMemberOnly: false }, { publiclyVisible: true }] });
    }

    clauses.push(viewer
        ? { OR: [{ phase: { not: "PLANNING" } }, { leadMentorId: viewer.id }, { administrators: { some: { personId: viewer.id } } }] }
        : { phase: { not: "PLANNING" } });
    return clauses;
}
