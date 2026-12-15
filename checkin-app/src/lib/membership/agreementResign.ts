import prisma from "@/lib/prisma";
import type { DbClient } from "@/lib/db-client";
import { membershipResignNowFloor } from "@/lib/membership/agreementVersions";
import { IN_FLIGHT_INITIAL, IN_FLIGHT_RENEWAL } from "@/lib/membership/lifecycle";
import { AGREEMENT_OWED_WHERE, householdsLatestPaidYears } from "@/lib/membership/personAgreementTriggers";

/**
 * Who owes a membership signature now, after the Board adopted a version with
 * "re-sign now": households whose lead's signature, and adults whose own
 * agreement for their household's latest paid year, is below the floor that adoption set
 * (`membershipResignNowFloor`). The fan-out opens their agreements; the Board
 * follows up from the needs-to-re-sign list. Nothing here blocks anyone.
 */

/** `AgreementResignRow` (agreementVersionSyntheticClassifications.ts). */
export interface AgreementResignRow {
    kind: "HOUSEHOLD" | "PERSON";
    householdId: number;
    householdName: string | null;
    personId: number | null;
    personName: string | null;
    signedVersion: number | null;
    minimumVersion: number;
    requestOpen: boolean;
}

/** A household owing a lead's re-sign. */
export interface HouseholdOwing {
    orgMembershipId: number;
    householdId: number;
    householdName: string | null;
    signedVersion: number | null;
    /** An agreement is open for a lead to sign: a re-sign, or the household's application. */
    requestOpen: boolean;
    hasOpenResign: boolean;
    /** An unsigned joining or renewal application, which signs the current version itself. */
    hasUnsignedApplication: boolean;
}

/** An adult owing their own agreement again for their household's latest paid year. */
export interface PersonOwing {
    personId: number;
    personName: string | null;
    householdId: number;
    householdName: string | null;
    signedVersion: number | null;
    requestOpen: boolean;
}

/** Highest recorded version among `rows`, or null when none records one. */
function highestVersion(rows: { agreementVersion: number | null }[]): number | null {
    const versions = rows.flatMap((r) => (r.agreementVersion === null ? [] : [r.agreementVersion]));
    return versions.length === 0 ? null : Math.max(...versions);
}

const below = (version: number | null, floor: number) => version === null || version < floor;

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
                select: { kind: true, status: true, agreementVersion: true, contractSignedAt: true },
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

/**
 * Adults who signed their own agreement for their household's latest paid year,
 * but none for it at or above `floor`. An adult whose household has paid for no
 * year is not listed: there is no year to re-sign for, so the fan-out opens none.
 */
export async function peopleOwingResign(db: DbClient, floor: number): Promise<PersonOwing[]> {
    const signed = { kind: "PERSON_AGREEMENT" as const, status: "ACTIVE" as const };
    const people = await db.person.findMany({
        where: { ...AGREEMENT_OWED_WHERE, personBgProcesses: { some: signed } },
        select: {
            id: true,
            name: true,
            householdId: true,
            household: { select: { name: true } },
            personBgProcesses: {
                where: { OR: [signed, { kind: "PERSON_AGREEMENT", status: "PENDING_EXTERNAL_ACTION" }] },
                select: { status: true, agreementVersion: true, membershipYear: true },
            },
        },
        orderBy: { id: "asc" },
    });
    const paidYears = await householdsLatestPaidYears([...new Set(people.map((p) => p.householdId))], db);
    return people.flatMap((p) => {
        const paidYear = paidYears.get(p.householdId);
        const signedThisYear = p.personBgProcesses.filter((r) => r.status === "ACTIVE" && r.membershipYear === paidYear);
        if (paidYear === undefined || signedThisYear.length === 0) return [];
        const signedVersion = highestVersion(signedThisYear);
        if (!below(signedVersion, floor)) return [];
        return [{
            personId: p.id,
            personName: p.name,
            householdId: p.householdId,
            householdName: p.household.name,
            signedVersion,
            requestOpen: p.personBgProcesses.some((r) => r.status === "PENDING_EXTERNAL_ACTION"),
        }];
    });
}

/** The needs-to-re-sign list: every household and adult owing a membership signature now. Empty when no adoption asked for one. */
export async function listAgreementResign(): Promise<AgreementResignRow[]> {
    const floor = await membershipResignNowFloor(prisma);
    if (floor === null) return [];
    const [households, people] = await Promise.all([householdsOwingResign(prisma, floor), peopleOwingResign(prisma, floor)]);
    return [
        ...households.map((h): AgreementResignRow => ({
            kind: "HOUSEHOLD",
            householdId: h.householdId,
            householdName: h.householdName,
            personId: null,
            personName: null,
            signedVersion: h.signedVersion,
            minimumVersion: floor,
            requestOpen: h.requestOpen,
        })),
        ...people.map((p): AgreementResignRow => ({
            kind: "PERSON",
            householdId: p.householdId,
            householdName: p.householdName,
            personId: p.personId,
            personName: p.personName,
            signedVersion: p.signedVersion,
            minimumVersion: floor,
            requestOpen: p.requestOpen,
        })),
    ];
}
