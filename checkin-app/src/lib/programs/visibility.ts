import type { Prisma } from "@/generated/prisma/client";
import { isMembershipFeeSettled } from "@/lib/orgMembership";

/** Who is looking at the program list. `seesAll` is for sysadmins and the Board. */
export type ProgramViewer = { id: number; seesAll: boolean };

/**
 * The conditions a program must all meet to be listed for this viewer, empty for
 * one who sees all. An `undefined` viewer is a signed-out visitor. `endingFrom`
 * also leaves out programs that ended before that day.
 */
export async function visibleProgramClauses(viewer: ProgramViewer | undefined, endingFrom?: Date): Promise<Prisma.ProgramWhereInput[]> {
    const clauses: Prisma.ProgramWhereInput[] = [];
    if (endingFrom) clauses.push({ endAt: { gte: endingFrom } });

    if (!viewer?.seesAll) {
        // A members-only program is hidden from non-members unless its leader opted
        // it into the public catalogue (publiclyVisible) — enrollment stays gated.
        // The membership fee is settled, not "is a member": a paid household awaiting
        // background clearance sees members-only programs too.
        if (!viewer || !(await isMembershipFeeSettled(viewer.id))) {
            clauses.push({ OR: [{ orgMemberOnly: false }, { publiclyVisible: true }] });
        }
        clauses.push({ phase: { not: "PLANNING" } });
    }

    if (!viewer || clauses.length === 0) return clauses;
    // Its leader and administrators are listed a program in planning whatever the other conditions say.
    const ownInPlanning: Prisma.ProgramWhereInput = {
        phase: "PLANNING",
        OR: [{ leadMentorId: viewer.id }, { administrators: { some: { personId: viewer.id } } }],
    };
    return [{ OR: [ownInPlanning, { AND: clauses }] }];
}
