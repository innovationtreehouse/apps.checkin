import prisma from "@/lib/prisma";
import type { DbClient } from "@/lib/db-client";
import { membershipResignNowFloor } from "@/lib/membership/agreementVersions";
import { below, highestVersion, householdsOwingResign } from "@/lib/membership/householdResign";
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
    /** The open request's process, which the Board's "Record paper signature" marks signed. */
    processId: number | null;
}

/** An adult owing their own agreement again for their household's latest paid year. */
export interface PersonOwing {
    personId: number;
    personName: string | null;
    householdId: number;
    householdName: string | null;
    signedVersion: number | null;
    requestOpen: boolean;
    processId: number | null;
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
                select: { id: true, status: true, agreementVersion: true, membershipYear: true },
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
            processId: p.personBgProcesses.find((r) => r.status === "PENDING_EXTERNAL_ACTION")?.id ?? null,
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
            processId: h.processId,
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
            processId: p.processId,
        })),
    ];
}
