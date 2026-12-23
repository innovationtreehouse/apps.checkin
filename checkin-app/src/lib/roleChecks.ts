import type { RoleFlag } from "@/lib/roles";

/** True when the user holds one of `roles`. A flag counts only when it is exactly `true`. */
export const hasAnyRole = (
  user: Partial<Record<RoleFlag, boolean>> | undefined,
  roles: readonly RoleFlag[],
): boolean => roles.some((r) => user?.[r] === true);

export const SYSADMIN_OR_BOARD = ["isSysadmin", "isBoardMember"] as const satisfies readonly RoleFlag[];
/** The finance areas admit FINANCE or BOARD; sysadmin has no access. */
export const FINANCE_OR_BOARD = ["isFinance", "isBoardMember"] as const satisfies readonly RoleFlag[];
