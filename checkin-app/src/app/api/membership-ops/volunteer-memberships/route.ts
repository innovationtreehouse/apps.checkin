import prisma from "@/lib/prisma";
import { leadMembersWhere } from "@/lib/household/leads";
import { handler } from "@/security/handler";
import { canonicalizeEmail } from "@/lib/emailNormalize";
import { IN_FLIGHT_INITIAL, IN_FLIGHT_RENEWAL, type ProcessStatus } from "@/lib/membership/lifecycle";
import type { OrgMembershipStatus } from "@/generated/prisma/client";
import { IN_LIVE_HOUSEHOLD } from "@/lib/household/archived";
import { SIGN_IN_VERIFIED_PERSON } from "@/lib/person/filters";
import { orgToday } from "@/lib/appSettings";
import { isMembershipLapsed } from "@/lib/membership/lapsed";
import { lastSettledYears, membershipYearCycle, validThroughShown } from "@/lib/membership/renewal";

export const dynamic = "force-dynamic";

/**
 * One volunteer roster row. Rows are HOUSEHOLD-grained because `isVolunteerFamily`
 * lives on OrgMembership (one per household) — volunteer status is a property of
 * the family's membership fee, not of a person.
 */
export type VolunteerRowStatus =
    /** Volunteer membership, ACTIVE and not lapsed. */
    | "VOLUNTEER"
    /** Volunteer household part-way through intake or renewal. */
    | "IN_PROGRESS"
    /** Volunteer household whose application a BG reviewer rejected — board-actionable. */
    | "BLOCKED"
    /** Volunteer household with no current membership and no live application. */
    | "INACTIVE"
    /** Designated email with no volunteer membership yet. */
    | "DESIGNATED"
    /** Designated email whose household holds a current full-price membership; the designation only bites at renewal. */
    | "NEXT_RENEWAL"
    /** Volunteer membership the board revoked or denied. */
    | "REVOKED";

/** A VolunteerDesignation backing a roster row. One Remove action per entry. */
export interface VolunteerRowDesignation {
    id: number;
    email: string;
    createdAt: string;
}

export interface VolunteerRow {
    key: string;
    status: VolunteerRowStatus;
    householdId: number | null;
    householdName: string | null;
    leads: string[];
    email: string | null;
    memberSince: string | null;
    /** Every designation resolving to this row — a household can hold several (both parents). */
    designations: VolunteerRowDesignation[];
}

const IN_FLIGHT = [...new Set([...IN_FLIGHT_INITIAL, ...IN_FLIGHT_RENEWAL])];

/**
 * Processes that still say something about a household's standing. BLOCKED sits
 * outside the IN_FLIGHT sets on purpose — those mirror the partial unique
 * indexes (lifecycle.ts) — but a blocked application is live and board-
 * actionable, so it is loaded here and ranked separately below.
 */
const LIVE_PROCESS: ProcessStatus[] = [...IN_FLIGHT, "BLOCKED"];

const LIVE_PROCESS_SELECT = { where: { status: { in: LIVE_PROCESS } }, select: { status: true } } as const;

/** A live application's contribution to the row status; null when there is none. */
const processStatus = (processes: { status: ProcessStatus }[]) =>
    processes.some((p) => p.status === "BLOCKED") ? "BLOCKED" : processes.length > 0 ? "IN_PROGRESS" : null;

/**
 * Membership and designation rows share this: a board decision outranks anything
 * a designation implies. DENIED blocks the household's login outright, so
 * "Pre-designated" would tell the board a family is queued up that cannot sign in.
 */
const isRevoked = (status: OrgMembershipStatus | undefined) => status === "REVOKED" || status === "DENIED";

/**
 * The ACTIVE memberships among `ids` whose valid-through day is behind the org's
 * today: the date `membershipValidThrough` gives, read for the whole roster at once.
 */
async function lapsedMemberships(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const [settings, today] = await Promise.all([
        prisma.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } }),
        orgToday(),
    ]);
    const boundary = settings?.orgMembershipYearBoundary;
    if (!boundary) return new Set();
    const cycle = membershipYearCycle(boundary, today);
    const years = await lastSettledYears(ids);
    return new Set(ids.filter((id) => isMembershipLapsed(validThroughShown(boundary, cycle, years.get(id) ?? null), today)));
}

/** GET — the volunteer roster: current volunteer households + pre-designated emails. */
export const GET = handler("GET /api/membership-ops/volunteer-memberships", async () => {
    const [memberships, designations] = await Promise.all([
        prisma.orgMembership.findMany({
            where: { isVolunteerFamily: true, household: { archivedAt: null } },
            select: {
                id: true,
                status: true,
                memberSince: true,
                household: {
                    select: {
                        id: true,
                        name: true,
                        householdMembers: {
                            where: leadMembersWhere(),
                            select: { name: true, email: true },
                            orderBy: { id: "asc" },
                        },
                    },
                },
                processes: LIVE_PROCESS_SELECT,
            },
        }),
        prisma.volunteerDesignation.findMany({ orderBy: { createdAt: "desc" } }),
    ]);

    // Resolve designated emails through the SAME rule that grants the fee —
    // canonicalizeEmail against sign-in-verified HOUSEHOLD LEADS (review.ts applyVolunteerFamilyStatus).
    // Matching any looser (case-only, or any household member) would show a
    // standing the engine will never produce.
    //
    // ponytail: O(n) scan over leads with an email, no indexed normalized column
    // — same tradeoff as api/webhooks/resend, fine at this org's scale.
    const wanted = new Set(designations.map((d) => canonicalizeEmail(d.email)));
    const leads = wanted.size
        ? await prisma.person.findMany({
              where: { email: { not: null }, ...leadMembersWhere(), ...IN_LIVE_HOUSEHOLD, ...SIGN_IN_VERIFIED_PERSON },
              select: {
                  email: true,
                  household: {
                      select: {
                          id: true,
                          name: true,
                          orgMembership: {
                              select: {
                                  id: true,
                                  status: true,
                                  memberSince: true,
                                  processes: LIVE_PROCESS_SELECT,
                              },
                          },
                          householdMembers: {
                              where: leadMembersWhere(),
                              select: { name: true },
                              orderBy: { id: "asc" },
                          },
                      },
                  },
              },
          })
        : [];

    const householdByEmail = new Map<string, (typeof leads)[number]["household"]>();
    for (const p of leads) {
        const key = canonicalizeEmail(p.email!);
        if (wanted.has(key) && !householdByEmail.has(key)) householdByEmail.set(key, p.household);
    }

    const lapsed = await lapsedMemberships(
        [...memberships, ...leads.map((p) => p.household.orgMembership)].flatMap((m) => (m?.status === "ACTIVE" ? [m.id] : [])),
    );
    const isCurrent = (m: { id: number; status: OrgMembershipStatus } | null) => m?.status === "ACTIVE" && !lapsed.has(m.id);

    const rows: VolunteerRow[] = memberships.map((m) => ({
        key: `hh:${m.household.id}`,
        status:
            isCurrent(m)
                ? "VOLUNTEER"
                : isRevoked(m.status)
                  ? "REVOKED"
                  : (processStatus(m.processes) ?? "INACTIVE"),
        householdId: m.household.id,
        householdName: m.household.name,
        leads: m.household.householdMembers.map((p) => p.name ?? "Unnamed"),
        email: m.household.householdMembers.find((p) => p.email)?.email ?? null,
        memberSince: isCurrent(m) ? m.memberSince.toISOString() : null,
        designations: [],
    }));

    const rowByHousehold = new Map(rows.map((r) => [r.householdId, r]));

    for (const d of designations) {
        const ref = { id: d.id, email: d.email, createdAt: d.createdAt.toISOString() };
        const household = householdByEmail.get(canonicalizeEmail(d.email)) ?? null;
        // Already on the roster — hang the designation off that row (so every one
        // of a household's designations keeps its own Remove) rather than
        // duplicating the household.
        const existing = household ? rowByHousehold.get(household.id) : undefined;
        if (existing) {
            existing.designations.push(ref);
            continue;
        }
        const membership = household?.orgMembership ?? null;
        const row: VolunteerRow = {
            key: `des:${d.id}`,
            status:
                isCurrent(membership)
                    ? "NEXT_RENEWAL"
                    : isRevoked(membership?.status)
                      ? "REVOKED"
                      : ((membership && processStatus(membership.processes)) ?? "DESIGNATED"),
            householdId: household?.id ?? null,
            householdName: household?.name ?? null,
            leads: household?.householdMembers.map((p) => p.name ?? "Unnamed") ?? [],
            email: d.email,
            memberSince: membership && isCurrent(membership) ? membership.memberSince.toISOString() : null,
            designations: [ref],
        };
        rows.push(row);
        if (household) rowByHousehold.set(household.id, row);
    }

    return { VolunteerRosterRow: rows };
});
