/**
 * The sidebar entries every signed-in person sees (and Programs, which is
 * public), plus the Personal pages whose gate is narrower than signed-in.
 */
import type { RoleFlag } from "@/lib/roles";
import type { NavGate, NavSection } from "@/lib/nav/types";
import { SYSADMIN_OR_BOARD, hasAnyRole, everyone, signedIn } from "@/lib/nav/gates";
import { shopRoles } from "@/lib/nav/sections/shopOps";

export const MY_HOUSEHOLD: NavSection = { id: "my-household", label: "My Household", href: "/my-household", links: [], visible: signedIn };
export const ATTENDANCE: NavSection = { id: "attendance", label: "Attendance", href: "/attendance", links: [], visible: signedIn };
export const PROGRAMS: NavSection = { id: "programs", label: "Programs", href: "/programs", links: [], visible: everyone };
export const COMMUNICATION: NavSection = { id: "communication", label: "Communication", href: "/communication", links: [], visible: signedIn };
export const INDEX: NavSection = { id: "index", label: "Index", href: "/index", links: [], visible: signedIn };

/** Trusted-adult management belongs to the household lead, not every household member. */
export const isHouseholdLead: NavGate = (u) => u?.householdLead === true;

const CERTIFICATION_GRID_ROLES = [...SYSADMIN_OR_BOARD, "isKeyholder"] as const satisfies readonly RoleFlag[];
/** Who reads the tool-certification grid: sysadmin, Board, keyholders, and a tool certifier in an active member household. /api/kioskdisplay/certifications admits the same sessions. */
export const seesCertificationGrid: NavGate = (u) =>
  hasAnyRole(u, CERTIFICATION_GRID_ROLES) || (shopRoles(u).isCertifier && u?.isActiveOrgMember === true);
