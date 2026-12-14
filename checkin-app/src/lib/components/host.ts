/**
 * The host side every component adapter and cron route shares: the session, the principal,
 * the org and the catalog's event source.
 *
 * BOOT-CLEAN: nothing here may EAGERLY import checkin auth. `@/lib/auth-options` (and
 * `@/security/handler`, which imports it transitively) throws at module load when
 * GOOGLE_CLIENT_ID is unset, which is how the deploy smoke test boots the image. So every
 * checkin-side dependency is loaded lazily, off the boot path.
 */
import { orgEventService } from "@checkin/global-catalog";
import type { CatalogPrincipal, OrgEventRecord, OrgIdentity } from "@checkin/global-catalog";
import type { Session } from "next-auth";
import { isAcceptedSession } from "@/lib/session/acceptedSession";

let cachedOrg: OrgIdentity | undefined;

/**
 * The signed-in user, or null for any session `authenticateRequest` would refuse: no positive
 * integer id, a denied household, or a caller the staging gate turns away. Every library adapter
 * builds its principal from this, so no library sees a session checkin itself rejects.
 */
export async function sessionUser(): Promise<Session["user"] | null> {
  // Lazy: importing auth-options at boot would crash a Google-credless boot.
  const [{ getServerSession }, { authOptions }, { config, isStagingAccessAllowed }] = await Promise.all([
    import("next-auth"),
    import("@/lib/auth-options"),
    import("@/lib/config"),
  ]);
  const user = (await getServerSession(authOptions))?.user;
  if (!user || !isAcceptedSession(user)) return null;
  if (config.isStaging() && !isStagingAccessAllowed(user)) return null;
  return user;
}

/** The signed-in person as a library principal; null for any session checkin refuses. */
export async function getPrincipal(): Promise<CatalogPrincipal | null> {
  const user = await sessionUser();
  return user ? { id: user.id, name: user.name ?? null } : null;
}

/**
 * Resolved on first use inside a request, never at boot (boot stays DB-free).
 * A deployment serves exactly one org: the Org registry must hold the one row
 * `config.orgId()` names and nothing else, or every call throws rather than
 * running as a guessed org. Only a verified row is cached. Every checkin-hosted
 * library receives this same accessor, so all stamp the same org id.
 */
export async function getOrg(): Promise<OrgIdentity> {
  if (cachedOrg) return cachedOrg;
  const [{ default: prisma }, { config }] = await Promise.all([import("@/lib/prisma"), import("@/lib/config")]);
  const orgId = config.orgId();
  const rows = await prisma.org.findMany({ select: { id: true, name: true }, orderBy: { id: "asc" }, take: 2 });
  if (rows.length === 0) throw new Error(`Org registry is empty; seed the configured org "${orgId}"`);
  if (rows.length > 1) {
    throw new Error(`Org registry holds more than one row; this deployment serves only the configured org "${orgId}"`);
  }
  const [row] = rows;
  if (row.id !== orgId) throw new Error(`Org registry holds "${row.id}", not the configured org "${orgId}"`);
  cachedOrg = row;
  return row;
}

/** S5 replay read, bound into each consumer library's event-source port. */
export function catalogEventsSince(orgId: string, afterId: number): Promise<OrgEventRecord[]> {
  return orgEventService.eventsSince(orgId, afterId);
}
