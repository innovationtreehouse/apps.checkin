import type { RoleFlag } from "@/lib/roles";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/roleChecks";

type Viewer = { id: number } & Partial<Record<RoleFlag, boolean>>;

/** Whether this person may open the program's management page. Each tab and API route narrows further. */
export function mayManageProgram(
    user: Viewer | undefined,
    program: { leadMentorId: number | null; viewerAdministers?: boolean },
): boolean {
    if (!user) return false;
    return hasAnyRole(user, [...SYSADMIN_OR_BOARD, "isFinance"])
        || user.id === program.leadMentorId
        || program.viewerAdministers === true;
}
