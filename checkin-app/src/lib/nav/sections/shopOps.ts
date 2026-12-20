/** The Shop Ops tabs (shop-ops/layout.tsx); /shop-ops redirects to the role-appropriate tab. */
import type { NavSection, NavUser } from "@/lib/nav/types";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

export interface ShopRoles {
  /** Sysadmin or Board Member: may create tools and see all assignments. */
  isSysAdminOrBoard: boolean;
  /** Sysadmin or Board Member, or holds MAY_CERTIFY_OTHERS: may grant certifications. */
  mayCertify: boolean;
}

export function shopRoles(user: NavUser | undefined): ShopRoles {
  const isSysAdminOrBoard = hasAnyRole(user, SYSADMIN_OR_BOARD);
  const mayCertify = isSysAdminOrBoard || !!user?.toolStatuses?.some((ts) => ts.level === "MAY_CERTIFY_OTHERS");
  return { isSysAdminOrBoard, mayCertify };
}

export const SHOP_OPS: NavSection = {
  id: "shop-ops",
  label: "Shop Ops",
  href: "/shop-ops",
  links: [
    { name: "Manage Tools & Certifications", href: "/shop-ops/manage", icon: "📋" },
    { name: "Create Tool", href: "/shop-ops/create", icon: "✨", visible: (u) => shopRoles(u).isSysAdminOrBoard },
    { name: "Live Certifications Center", href: "/shop-ops/live", icon: "📊" },
  ],
  visible: (u) => shopRoles(u).mayCertify,
};

/** Landing tab for /shop-ops: Manage for certifiers (incl. sysadmins and Board Members), else Live. */
export function defaultShopTab(roles: ShopRoles): string {
  return roles.mayCertify ? "/shop-ops/manage" : "/shop-ops/live";
}
