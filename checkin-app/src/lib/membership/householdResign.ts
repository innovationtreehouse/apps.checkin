import type { DbClient } from "@/lib/db-client";
import { membershipResignNowFloor } from "@/lib/membership/agreementVersions";
import { IN_FLIGHT_INITIAL, IN_FLIGHT_RENEWAL } from "@/lib/membership/lifecycle";

/*
 * Which member households owe a lead's re-sign. Takes a client and imports no
 * Prisma client of its own, so the signing-request copier can read it from
 * modules that client pages reach.
 */

/** A household owing a lead's re-sign. */
export interface HouseholdOwing {
    orgMembershipId: number;
    householdId: number;
    householdName: string | null;
    signedVersion: number | null;
    /** An agreement is open for a lead to sign: a re-sign, or the household's application. */
    requestOpen: boolean;
    /** The open agreement's process, which "Record paper signature" marks signed. */
    processId: number | null;
    hasOpenResign: boolean;
    /** An unsigned joining or renewal application, which signs the current version itself. */
    hasUnsignedApplication: boolean;
}

/** The open agreement to record as signed: the re-sign when one is open, since an application's signature also moves the application on. */
function openProcessId(unsigned: { id: number; kind: string; status: string }[]): number | null {
    const open = unsigned.filter((p) => p.status === "PENDING_EXTERNAL_ACTION");
    return (open.find((p) => p.kind === "MEMBERSHIP_RESIGN") ?? open[0])?.id ?? null;
}

/** Highest recorded version among `rows`, or null when none records one. */
export function highestVersion(rows: { agreementVersion: number | null }[]): number | null {
    const versions = rows.flatMap((r) => (r.agreementVersion === null ? [] : [r.agreementVersion]));
    return versions.length === 0 ? null : Math.max(...versions);
}

export const below = (version: number | null, floor: number) => version === null || version < floor;

/**
 * Member households whose newest lead signature is below `floor`. Versions only
 * move forward, so the highest signed version is the latest signature.
 */
export async function householdsOwingResign(db: DbClient, floor: number, orgMembershipId?: number): Promise<HouseholdOwing[]> {
    const memberships = await db.orgMembership.findMany({
        where: { status: "ACTIVE", ...(orgMembershipId === undefined ? {} : { id: orgMembershipId }) },
        select: {
            id: true,
            householdId: true,
            household: { select: { name: true } },
            processes: {
                where: { kind: { in: ["INITIAL", "RENEWAL", "MEMBERSHIP_RESIGN"] }, status: { not: "ARCHIVED" } },
                select: { id: true, kind: true, status: true, agreementVersion: true, contractSignedAt: true },
            },
        },
        orderBy: { householdId: "asc" },
    });
    const owing: HouseholdOwing[] = [];
    for (const m of memberships) {
        const signedVersion = highestVersion(m.processes.filter((p) => p.contractSignedAt !== null));
        if (!below(signedVersion, floor)) continue;
        const unsigned = m.processes.filter((p) => p.contractSignedAt === null);
        const inFlight = (p: (typeof unsigned)[number]) =>
            (p.kind === "INITIAL" && IN_FLIGHT_INITIAL.includes(p.status)) || (p.kind === "RENEWAL" && IN_FLIGHT_RENEWAL.includes(p.status));
        owing.push({
            orgMembershipId: m.id,
            householdId: m.householdId,
            householdName: m.household.name,
            signedVersion,
            requestOpen: unsigned.some((p) => p.status === "PENDING_EXTERNAL_ACTION"),
            processId: openProcessId(unsigned),
            hasOpenResign: unsigned.some((p) => p.kind === "MEMBERSHIP_RESIGN" && p.status === "PENDING_EXTERNAL_ACTION"),
            hasUnsignedApplication: unsigned.some(inFlight),
        });
    }
    return owing;
}

/** Whether a member household's newest lead signature is below the floor a "re-sign now" adoption set. */
export async function householdOwesResignNow(db: DbClient, orgMembershipId: number): Promise<boolean> {
    const floor = await membershipResignNowFloor(db);
    return floor !== null && (await householdsOwingResign(db, floor, orgMembershipId)).length > 0;
}

