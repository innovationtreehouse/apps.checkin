import type { AgreementDocument, AgreementResignTiming, OrgMembershipProcessKind } from "@/generated/prisma/client";
import prisma from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { orgToday } from "@/lib/appSettings";
import { liveMembershipYear } from "@/lib/programYear";
import { personActor, recordAudit, type AuditActor } from "@/lib/auditActor";
import type { TxClient } from "@/lib/db-client";
import { isPrismaError } from "@/lib/prismaUniqueViolation";
import { lockOrgMembershipRows, lockPersonRows } from "@/lib/lockOrder";
import { agreementVersionKey, readAgreementFile } from "@/lib/membership/contract/agreementVersionFile";
import {
    AGREEMENT_LABEL,
    agreementBaselineVersion,
    agreementMinimum,
    currentAgreementVersion,
    requestBelowWhere,
    SIGNING_KINDS,
} from "@/lib/membership/agreementVersions";
import { householdsOwingResign, peopleOwingResign } from "@/lib/membership/agreementResign";
import { createKva, KVA_KIND } from "@/lib/membership/keyVolunteerProcess";
import { recallSigningRequests } from "@/lib/membership/keyVolunteer";
import { fromWhere, openProcess } from "@/lib/membership/lifecycle";
import { currentAgreementSince, openPersonAgreement, personLatestPaidYear } from "@/lib/membership/personAgreementTriggers";

/**
 * The Board adopts the next version of an agreement, or changes the minimum version
 * that counts without a new file. Adopting: a sysadmin has placed the PDF at the
 * version key, a preview reads and fingerprints it, and the confirmation, carrying
 * that fingerprint, records the version. Either way, a raised minimum cancels the
 * requests below it and asks those below it to sign: Key Volunteers always, members
 * when the Board chooses "re-sign now" rather than "at the next renewal".
 */

export type AdoptionErrorCode = "invalid" | "not_set_up" | "file" | "file_changed" | "already_adopted" | "minimum_changed" | "not_a_raise";

const STATUS: Record<AdoptionErrorCode, number> = {
    invalid: 400,
    not_set_up: 409,
    file: 409,
    file_changed: 409,
    already_adopted: 409,
    minimum_changed: 409,
    not_a_raise: 400,
};

export class AgreementAdoptionError extends Error {
    readonly status: number;
    constructor(public readonly code: AdoptionErrorCode, message: string) {
        super(message);
        this.name = "AgreementAdoptionError";
        this.status = STATUS[code];
    }
}

export interface AdoptionRequest {
    document: AgreementDocument;
    minimumVersion: number;
    resignTiming?: AgreementResignTiming | null;
    note?: string | null;
    /** The fingerprint the Board confirmed from the preview; absent for the preview itself. */
    sha256?: string | null;
}

export type MinimumChangeRequest = Omit<AdoptionRequest, "sha256">;

/** `AgreementVersion` (agreementVersionSyntheticClassifications.ts); `adoptedAt` is null on a preview. */
export interface AgreementVersionView {
    document: AgreementDocument;
    version: number;
    s3Key: string;
    sha256: string;
    byteSize: number;
    pageCount: number;
    minimumVersion: number;
    resignTiming: AgreementResignTiming | null;
    note: string | null;
    adoptedAt: Date | null;
}

/** `AgreementVersionAdoption` (agreementVersionSyntheticClassifications.ts). */
export interface AgreementVersionAdoption {
    adopted: boolean;
    previousMinimumVersion: number;
    requestsCancelled: number;
    agreementsOpened: number;
    version: AgreementVersionView;
}

/** `AgreementMinimumChangeRow` (agreementVersionSyntheticClassifications.ts). */
export interface AgreementMinimumChangeView {
    document: AgreementDocument;
    minimumVersion: number;
    resignTiming: AgreementResignTiming | null;
    note: string | null;
    changedAt: Date;
}

/** `AgreementMinimumRaise` (agreementVersionSyntheticClassifications.ts). */
export interface AgreementMinimumChangeResult {
    changed: true;
    previousMinimumVersion: number;
    requestsCancelled: number;
    agreementsOpened: number;
    change: AgreementMinimumChangeView;
}

const NOTE_MAX = 2000;

/** Every adopted version, newest first within each document. */
export async function listAgreementVersions(): Promise<AgreementVersionView[]> {
    const rows = await prisma.agreementDocumentVersion.findMany({ orderBy: [{ document: "asc" }, { version: "desc" }] });
    return rows.map(({ document, version, s3Key, sha256, byteSize, pageCount, minimumVersion, resignTiming, note, adoptedAt }) => ({
        document, version, s3Key, sha256, byteSize, pageCount, minimumVersion, resignTiming, note, adoptedAt,
    }));
}

/** Every minimum change, newest first within each document. */
export async function listAgreementMinimumChanges(): Promise<AgreementMinimumChangeView[]> {
    const rows = await prisma.agreementMinimumChange.findMany({ orderBy: [{ document: "asc" }, { changedAt: "desc" }, { id: "desc" }] });
    return rows.map(({ document, minimumVersion, resignTiming, note, changedAt }) => ({ document, minimumVersion, resignTiming, note, changedAt }));
}

/** The re-sign timing a new minimum carries: the Board's choice for a raised membership minimum, otherwise none. */
function resignTimingFor(document: AgreementDocument, raised: boolean, requested: AgreementResignTiming | null | undefined) {
    const timing = document === "MEMBERSHIP" && raised ? (requested ?? "NEXT_RENEWAL") : null;
    if (requested && timing === null) {
        throw new AgreementAdoptionError("invalid", "Re-sign timing applies only when the membership agreement's minimum goes up.");
    }
    return timing;
}

function checkedNote(note: string | null | undefined): string | null {
    const trimmed = note?.trim() || null;
    if (trimmed && trimmed.length > NOTE_MAX) throw new AgreementAdoptionError("invalid", `The note is longer than ${NOTE_MAX} characters.`);
    return trimmed;
}

/**
 * Serialises adoptions and minimum changes of one document, then refuses when the
 * minimum, or with `expectedVersion` the current version, is no longer the one the
 * Board decided against.
 */
async function lockMinimum(tx: TxClient, document: AgreementDocument, expected: number, expectedVersion?: number) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agreement-minimum:${document}`}))`;
    const minimum = await agreementMinimum(tx, document);
    if (minimum !== expected) {
        throw new AgreementAdoptionError("minimum_changed", `The ${AGREEMENT_LABEL[document]}'s minimum changed to ${minimum} meanwhile. Reload and decide again.`);
    }
    if (expectedVersion !== undefined) {
        const current = await currentAgreementVersion(tx, document);
        if (current?.version !== expectedVersion) {
            throw new AgreementAdoptionError("minimum_changed", `Version ${current?.version} of the ${AGREEMENT_LABEL[document]} was adopted meanwhile. Reload and decide again.`);
        }
    }
}

/** Previews (no `sha256`) or confirms the adoption of `request.document`'s next version. */
export async function adoptAgreementVersion(actorId: number, request: AdoptionRequest): Promise<AgreementVersionAdoption> {
    const { document } = request;
    const label = AGREEMENT_LABEL[document];
    const [current, previousMinimumVersion] = await Promise.all([currentAgreementVersion(prisma, document), agreementMinimum(prisma, document)]);
    if (!current || previousMinimumVersion === null) {
        throw new AgreementAdoptionError("not_set_up", `No version of the ${label} has been adopted yet. The version in use is adopted by the setup script first.`);
    }
    const version = current.version + 1;
    const minimumVersion = request.minimumVersion;
    if (!Number.isInteger(minimumVersion) || minimumVersion < 1 || minimumVersion > version) {
        throw new AgreementAdoptionError("invalid", `The minimum version must be a whole number from 1 to ${version}.`);
    }
    const raised = minimumVersion > previousMinimumVersion;
    const resignTiming = resignTimingFor(document, raised, request.resignTiming);
    const note = checkedNote(request.note);

    const s3Key = agreementVersionKey(document, version);
    const file = await readAgreementFile(document, s3Key);
    if (!file.ok) throw new AgreementAdoptionError("file", `${label} version ${version}: ${file.detail}`);
    const view: AgreementVersionView = { document, version, s3Key, ...file.facts, minimumVersion, resignTiming, note, adoptedAt: null };

    if (!request.sha256) return { adopted: false, previousMinimumVersion, requestsCancelled: 0, agreementsOpened: 0, version: view };
    if (request.sha256 !== file.facts.sha256) {
        throw new AgreementAdoptionError("file_changed", `The file at ${s3Key} changed after it was checked. Check it again before adopting.`);
    }

    const actor = personActor(actorId);
    let committed: { adoptedAt: Date } & RaiseEffects;
    try {
        committed = await prisma.$transaction(async (tx) => {
            await lockMinimum(tx, document, previousMinimumVersion);
            const row = await tx.agreementDocumentVersion.create({
                data: { document, version, s3Key, ...file.facts, minimumVersion, resignTiming, note, adoptedById: actorId },
            });
            await recordAudit(tx, actor, {
                action: "CREATE",
                tableName: "AgreementDocumentVersion",
                affectedEntityId: row.id,
                newData: { document, version, s3Key, sha256: file.facts.sha256, minimumVersion, resignTiming },
            });
            const effects = await applyMinimum(tx, {
                document,
                previousMinimumVersion,
                minimumVersion,
                resignTiming,
                version,
                actor,
                audit: { tableName: "AgreementDocumentVersion", id: row.id },
                reason: `${label} version ${version} adopted with minimum ${minimumVersion}`,
            });
            return { adoptedAt: row.adoptedAt, ...effects };
        }, { maxWait: 5_000, timeout: 60_000 });
    } catch (e) {
        if (isPrismaError(e, "P2002")) throw new AgreementAdoptionError("already_adopted", `${label} version ${version} was just adopted by someone else. Reload to see it.`);
        throw e;
    }

    const peopleOpened = await afterMinimumCommit(committed, minimumVersion, resignTiming, actorId);
    return {
        adopted: true,
        previousMinimumVersion,
        requestsCancelled: committed.requestsCancelled,
        agreementsOpened: committed.agreementsOpened + peopleOpened,
        version: { ...view, adoptedAt: committed.adoptedAt },
    };
}

/**
 * Raises `request.document`'s minimum without adopting a new file, with the effects of
 * raising it at adoption. A lower minimum is set only by adopting a new version.
 */
export async function changeAgreementMinimum(actorId: number, request: MinimumChangeRequest): Promise<AgreementMinimumChangeResult> {
    const { document } = request;
    const label = AGREEMENT_LABEL[document];
    const [current, previousMinimumVersion] = await Promise.all([currentAgreementVersion(prisma, document), agreementMinimum(prisma, document)]);
    if (!current || previousMinimumVersion === null) {
        throw new AgreementAdoptionError("not_set_up", `No version of the ${label} has been adopted yet. The version in use is adopted by the setup script first.`);
    }
    const minimumVersion = request.minimumVersion;
    if (!Number.isInteger(minimumVersion) || minimumVersion < 1 || minimumVersion > current.version) {
        throw new AgreementAdoptionError("invalid", `The minimum version must be a whole number from 1 to ${current.version}, the current version.`);
    }
    if (minimumVersion <= previousMinimumVersion) {
        throw new AgreementAdoptionError(
            "not_a_raise",
            `The ${label} minimum is already ${previousMinimumVersion}; raise it above that. A lower minimum is set only when adopting a new version.`,
        );
    }
    const resignTiming = resignTimingFor(document, true, request.resignTiming);
    const note = checkedNote(request.note);

    const actor = personActor(actorId);
    const committed = await prisma.$transaction(async (tx) => {
        await lockMinimum(tx, document, previousMinimumVersion, current.version);
        const row = await tx.agreementMinimumChange.create({ data: { document, minimumVersion, resignTiming, note, changedById: actorId } });
        await recordAudit(tx, actor, {
            action: "CREATE",
            tableName: "AgreementMinimumChange",
            affectedEntityId: row.id,
            newData: { document, minimumVersion, resignTiming },
        });
        const effects = await applyMinimum(tx, {
            document,
            previousMinimumVersion,
            minimumVersion,
            resignTiming,
            version: current.version,
            actor,
            audit: { tableName: "AgreementMinimumChange", id: row.id },
            reason: `${label} minimum changed to ${minimumVersion}`,
        });
        return { changedAt: row.changedAt, ...effects };
    }, { maxWait: 5_000, timeout: 60_000 });

    const peopleOpened = await afterMinimumCommit(committed, minimumVersion, resignTiming, actorId);
    return {
        changed: true,
        previousMinimumVersion,
        requestsCancelled: committed.requestsCancelled,
        agreementsOpened: committed.agreementsOpened + peopleOpened,
        change: { document, minimumVersion, resignTiming, note, changedAt: committed.changedAt },
    };
}

interface RaiseEffects {
    requestsCancelled: number;
    agreementsOpened: number;
    recallRequestIds: string[];
}

/**
 * Records a minimum change in the audit log and, when it is a raise, cancels the
 * requests below it and opens the agreements it asks for at `version`, the current one.
 */
async function applyMinimum(tx: TxClient, change: {
    document: AgreementDocument;
    previousMinimumVersion: number;
    minimumVersion: number;
    resignTiming: AgreementResignTiming | null;
    version: number;
    actor: AuditActor;
    audit: { tableName: "AgreementDocumentVersion" | "AgreementMinimumChange"; id: number };
    reason: string;
}): Promise<RaiseEffects> {
    const { document, previousMinimumVersion, minimumVersion, actor } = change;
    if (minimumVersion !== previousMinimumVersion) {
        await recordAudit(tx, actor, {
            action: "EDIT",
            tableName: change.audit.tableName,
            affectedEntityId: change.audit.id,
            oldData: { document, minimumVersion: previousMinimumVersion },
            newData: { document, minimumVersion },
        });
    }
    if (document === "KEY_VOLUNTEER") await mirrorKvaMinimum(tx, minimumVersion, actor);
    if (minimumVersion <= previousMinimumVersion) return { requestsCancelled: 0, agreementsOpened: 0, recallRequestIds: [] };

    // Every row the raise writes is locked first, in lib/lockOrder.ts order, so a concurrent person merge can't deadlock it.
    const requests = await requestsBelow(tx, document, minimumVersion);
    const resignsNow = document === "MEMBERSHIP" && change.resignTiming === "NOW";
    const owing = resignsNow ? await householdsOwingResign(tx, minimumVersion) : [];
    await lockOrgMembershipRows(tx, [...requests.map((r) => r.orgMembershipId), ...owing.map((h) => h.orgMembershipId)]);
    const keyVolunteers = document === "KEY_VOLUNTEER" ? await keyVolunteerIds(tx) : [];
    await lockPersonRows(tx, [...requests.map((r) => r.subjectPersonId), ...keyVolunteers]);

    const cancelled = await cancelRequests(tx, requests, actor, change.reason);
    const opened = document === "KEY_VOLUNTEER"
        ? await openKvasBelow(tx, minimumVersion, change.version, new Set(keyVolunteers), actor)
        : resignsNow ? await openHouseholdResigns(tx, minimumVersion, new Set(owing.map((h) => h.orgMembershipId)), actor) : 0;
    return { requestsCancelled: cancelled.count, agreementsOpened: opened, recallRequestIds: cancelled.requestIds };
}

/** Recalls the cancelled requests and, for a membership re-sign now, opens each adult's own agreement. */
async function afterMinimumCommit(effects: RaiseEffects, minimumVersion: number, resignTiming: AgreementResignTiming | null, actorId: number) {
    await recallSigningRequests(effects.recallRequestIds);
    return resignTiming === "NOW" ? openPersonAgreementsBelow(minimumVersion, actorId) : 0;
}

/** Keeps the Board setting the older code compares a KVA signature against equal to the minimum. */
async function mirrorKvaMinimum(tx: TxClient, minimumVersion: number, actor: AuditActor) {
    const settings = await tx.boardSettings.findUnique({ where: { id: 1 }, select: { keyVolunteerAgreementVersion: true } });
    if (settings?.keyVolunteerAgreementVersion === minimumVersion) return;
    await tx.boardSettings.upsert({
        where: { id: 1 },
        create: { id: 1, keyVolunteerAgreementVersion: minimumVersion },
        update: { keyVolunteerAgreementVersion: minimumVersion },
    });
    await recordAudit(tx, actor, {
        action: "EDIT",
        tableName: "BoardSettings",
        affectedEntityId: 1,
        oldData: { keyVolunteerAgreementVersion: settings?.keyVolunteerAgreementVersion ?? null },
        newData: { keyVolunteerAgreementVersion: minimumVersion },
    });
}

/** A KVA carries its version from when it opens, so a cancelled one closes and is reopened at the current version. */
const CLOSES_ON_CANCEL: readonly OrgMembershipProcessKind[] = [KVA_KIND];

/**
 * Every unsigned request open at a version below `minimum`, read without a lock; a
 * request recording no version counts as the baseline version. An open KVA counts
 * whether or not its request exists yet, since it carries its version from the
 * moment it opens.
 */
async function requestsBelow(tx: TxClient, document: AgreementDocument, minimum: number) {
    const baseline = await agreementBaselineVersion(tx, document);
    return tx.orgMembershipProcess.findMany({
        where: {
            kind: { in: [...SIGNING_KINDS[document]] },
            contractSignedAt: null,
            AND: [
                requestBelowWhere(minimum, baseline),
                document === "KEY_VOLUNTEER" ? fromWhere("PENDING_EXTERNAL_ACTION") : { zohoEnvelopeId: { not: null }, ...openProcess.where },
            ],
        },
        select: { id: true, kind: true, status: true, zohoEnvelopeId: true, agreementVersion: true, orgMembershipId: true, subjectPersonId: true },
    });
}

/** Key Volunteers, whose Person rows a KVA raise locks before it archives or opens their agreements. */
async function keyVolunteerIds(tx: TxClient): Promise<number[]> {
    return (await tx.personRole.findMany({ where: { role: "KEY_VOLUNTEER" }, select: { personId: true } })).map((r) => r.personId);
}

/**
 * Cancels the requests `requestsBelow` read, one audit row each, refusing any that
 * changed since. A KVA is archived. Every other agreement (an application, an adult's
 * own agreement, a household re-sign) keeps its place and loses only the request,
 * so its "Sign" stays and creates a request at the current version. Returns the
 * Zoho request ids to recall once the transaction commits.
 */
async function cancelRequests(tx: TxClient, open: Awaited<ReturnType<typeof requestsBelow>>, actor: AuditActor, reason: string) {
    const requestIds: string[] = [];
    let count = 0;
    for (const process of open) {
        const closes = CLOSES_ON_CANCEL.includes(process.kind);
        if (closes && process.status !== "PENDING_EXTERNAL_ACTION") continue;
        const where = { id: process.id, contractSignedAt: null, zohoEnvelopeId: process.zohoEnvelopeId, agreementVersion: process.agreementVersion };
        const { count: changed } = closes
            ? await tx.orgMembershipProcess.updateMany({
                  where: { ...where, ...fromWhere("PENDING_EXTERNAL_ACTION") },
                  data: { status: "ARCHIVED", archivedFromStatus: "PENDING_EXTERNAL_ACTION", stageEnteredAt: new Date() },
              })
            : await tx.orgMembershipProcess.updateMany({
                  where,
                  data: { zohoEnvelopeId: null, zohoActionId: null, zohoSignerPersonId: null, agreementVersion: null, agreementSha256: null, signatureSource: null },
              });
        if (changed !== 1) continue;
        count++;
        await recordAudit(tx, actor, {
            action: "EDIT",
            tableName: "OrgMembershipProcess",
            affectedEntityId: process.id,
            oldData: { status: process.status, zohoEnvelopeId: process.zohoEnvelopeId, agreementVersion: process.agreementVersion },
            newData: closes ? { status: "ARCHIVED", reason } : { zohoEnvelopeId: null, agreementVersion: null, reason },
        });
        if (process.zohoEnvelopeId) requestIds.push(process.zohoEnvelopeId);
    }
    return { count, requestIds };
}

/**
 * Opens an agreement at `version` for every Key Volunteer with neither one open nor a
 * signature at or above `minimum`, among those whose Person row the caller locked.
 */
async function openKvasBelow(tx: TxClient, minimum: number, version: number, locked: ReadonlySet<number>, actor: AuditActor): Promise<number> {
    const holders = await tx.personRole.findMany({
        where: {
            role: "KEY_VOLUNTEER",
            person: {
                personBgProcesses: {
                    none: {
                        kind: KVA_KIND,
                        OR: [{ ...fromWhere("PENDING_EXTERNAL_ACTION") }, { status: "ACTIVE", agreementVersion: { gte: minimum } }],
                    },
                },
            },
        },
        select: { personId: true },
    });
    const opening = holders.filter((h) => locked.has(h.personId));
    for (const { personId } of opening) await createKva(tx, personId, version, actor);
    return opening.length;
}

/**
 * Opens a lead's re-sign for each member household whose newest signature is below
 * `minimum`, unless one is already open or an unsigned application will collect it.
 * Only households whose membership row the caller locked are opened, so two
 * raises can't open two; one that started owing since is left to the nightly trigger.
 * Each re-sign is for the live membership year on the org's today; with no boundary set
 * there is no year, and none opens.
 */
async function openHouseholdResigns(tx: TxClient, minimum: number, locked: ReadonlySet<number>, actor: AuditActor): Promise<number> {
    const settings = await tx.boardSettings.findUnique({ where: { id: 1 }, select: { orgMembershipYearBoundary: true } });
    const membershipYear = liveMembershipYear(settings?.orgMembershipYearBoundary, await orgToday(new Date(), tx));
    if (membershipYear === null) return 0;
    let opened = 0;
    for (const household of await householdsOwingResign(tx, minimum)) {
        if (!locked.has(household.orgMembershipId) || household.hasOpenResign || household.hasUnsignedApplication) continue;
        const open = await tx.orgMembershipProcess.count({
            where: { orgMembershipId: household.orgMembershipId, kind: "MEMBERSHIP_RESIGN", ...fromWhere("PENDING_EXTERNAL_ACTION") },
        });
        if (open > 0) continue;
        const created = await tx.orgMembershipProcess.create({
            data: { kind: "MEMBERSHIP_RESIGN", orgMembershipId: household.orgMembershipId, status: "PENDING_EXTERNAL_ACTION", membershipYear },
        });
        await recordAudit(tx, actor, {
            action: "CREATE",
            tableName: "OrgMembershipProcess",
            affectedEntityId: created.id,
            newData: { kind: "MEMBERSHIP_RESIGN", status: "PENDING_EXTERNAL_ACTION", orgMembershipId: household.orgMembershipId, membershipYear },
        });
        opened++;
    }
    return opened;
}

/**
 * Opens a fresh agreement for each adult whose own signature this membership year is
 * below `minimum`, through the same guard the nightly trigger uses. Runs after the
 * adoption commits; anyone it misses is opened by the nightly trigger.
 */
async function openPersonAgreementsBelow(minimum: number, actorId: number): Promise<number> {
    const today = await orgToday(new Date());
    const since = await currentAgreementSince(today);
    let opened = 0;
    for (const person of await peopleOwingResign(prisma, minimum, since)) {
        if (person.requestOpen) continue;
        try {
            const year = await personLatestPaidYear(person.personId);
            if (year !== null && await openPersonAgreement(person.personId, today, year, { actorId })) opened++;
        } catch (err) {
            logger.error(`Failed to open a membership re-sign for person ${person.personId}:`, err);
        }
    }
    return opened;
}
