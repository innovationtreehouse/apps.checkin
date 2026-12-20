import type { AgreementDocument, CloseReason, OrgMembershipProcess, OrgMembershipProcessKind, SigningRequest, SigningRequestStatus } from "@/generated/prisma/client";
import type { TxClient } from "@/lib/db-client";
import { recordAudit, systemActor } from "@/lib/auditActor";
import { householdOwesResignNow } from "@/lib/membership/householdResign";
import { fromWhere } from "@/lib/membership/lifecycle";

/*
 * Every signing write lands on the process row first, which locks it, and then on its
 * SigningRequest in the same transaction. An agreement row's request has the row's own
 * id; an application links a request of its own through signingRequestId.
 */

const AGREEMENT_KINDS: readonly OrgMembershipProcessKind[] = ["MEMBERSHIP_RESIGN", "PERSON_AGREEMENT", "KEY_VOLUNTEER_AGREEMENT"];
const APPLICATION_KINDS: readonly OrgMembershipProcessKind[] = ["INITIAL", "RENEWAL"];

/** The status SigningRequest's generated column derives from these columns. */
function requestStatus(row: { archivedAt: Date | null; contractSignedAt: Date | null }): SigningRequestStatus {
    if (row.archivedAt) return "ARCHIVED";
    return row.contractSignedAt ? "ACTIVE" : "PENDING_EXTERNAL_ACTION";
}

function documentOf(kind: OrgMembershipProcessKind): AgreementDocument {
    return kind === "KEY_VOLUNTEER_AGREEMENT" ? "KEY_VOLUNTEER" : "MEMBERSHIP";
}

/** Who may sign: any lead of the household for a household's agreement, else the named person. */
function ownerOf(p: OrgMembershipProcess) {
    const household = p.kind === "MEMBERSHIP_RESIGN" || APPLICATION_KINDS.includes(p.kind);
    return household ? { orgMembershipId: p.orgMembershipId, subjectPersonId: null } : { orgMembershipId: null, subjectPersonId: p.subjectPersonId };
}

/** The request's copy of the row's signing columns. A Board-recorded signature names no signer. */
function signingColumns(p: OrgMembershipProcess) {
    return {
        agreementVersion: p.agreementVersion,
        agreementSha256: p.agreementSha256,
        zohoEnvelopeId: p.zohoEnvelopeId,
        zohoActionId: p.zohoActionId,
        zohoClaimedAt: p.zohoClaimedAt,
        claimedById: p.zohoSignerPersonId,
        contractSignedAt: p.contractSignedAt,
        signedById: p.contractSignedAt ? p.zohoSignerPersonId : null,
        signatureSource: p.signatureSource,
    };
}

function hasSigningData(p: OrgMembershipProcess): boolean {
    return [p.zohoEnvelopeId, p.zohoActionId, p.zohoSignerPersonId, p.zohoClaimedAt, p.contractSignedAt, p.agreementVersion, p.agreementSha256, p.signatureSource]
        .some((v) => v !== null);
}

type Closure = { archivedAt: Date | null; archivedReason: CloseReason | null };

const OPEN: Closure = { archivedAt: null, archivedReason: null };

/**
 * Copies each process row's signing state to its request, after the caller wrote the
 * row in this transaction. `closeReason` is why an agreement closed, when this write
 * closed it; a request already closed keeps its reason. Rows of other kinds, and ids
 * that match no row, are skipped.
 */
export async function copySigningToRequests(tx: TxClient, processIds: readonly number[], closeReason?: CloseReason): Promise<void> {
    if (processIds.length === 0) return;
    const rows = await tx.orgMembershipProcess.findMany({ where: { id: { in: [...processIds] } }, orderBy: { id: "asc" } });
    for (const row of rows) {
        if (AGREEMENT_KINDS.includes(row.kind)) await copyAgreement(tx, row, closeReason ?? "BOARD");
        else if (APPLICATION_KINDS.includes(row.kind)) await copyApplication(tx, row);
    }
    const households = new Set(rows.filter(isHouseholdRow).flatMap((r) => (r.orgMembershipId === null ? [] : [r.orgMembershipId])));
    for (const orgMembershipId of households) await closeHeldResignRequests(tx, orgMembershipId);
}

function isHouseholdRow(p: OrgMembershipProcess): boolean {
    return p.kind === "MEMBERSHIP_RESIGN" || APPLICATION_KINDS.includes(p.kind);
}

/**
 * Closes the household's requests that stayed open as its re-sign after their
 * applications closed, once an open re-sign row stands for that obligation or the
 * household no longer owes it.
 */
async function closeHeldResignRequests(tx: TxClient, orgMembershipId: number) {
    const held = { orgMembershipId, archivedAt: null, contractSignedAt: null, applications: { some: {}, every: { status: "ARCHIVED" as const } } };
    if (await tx.signingRequest.count({ where: held }) === 0) return;
    const openResign = await tx.orgMembershipProcess.count({ where: { orgMembershipId, kind: "MEMBERSHIP_RESIGN", ...fromWhere("PENDING_EXTERNAL_ACTION") } });
    if (openResign === 0 && await householdOwesResignNow(tx, orgMembershipId)) return;
    const now = new Date();
    await tx.signingRequest.updateMany({ where: held, data: { archivedAt: now, archivedReason: "APPLICATION_CLOSED", stageEnteredAt: now } });
}

async function copyAgreement(tx: TxClient, row: OrgMembershipProcess, closeReason: CloseReason) {
    const request = await tx.signingRequest.findUnique({ where: { id: row.id } });
    const closure: Closure = row.status !== "ARCHIVED"
        ? OPEN
        : request?.archivedAt
            ? { archivedAt: request.archivedAt, archivedReason: request.archivedReason }
            : { archivedAt: row.archivedAt ?? row.stageEnteredAt ?? new Date(), archivedReason: closeReason };
    const data = { document: documentOf(row.kind), ...ownerOf(row), ...signingColumns(row), ...closure, stageEnteredAt: row.stageEnteredAt };
    if (request) await tx.signingRequest.update({ where: { id: row.id }, data });
    else await tx.signingRequest.create({ data: { id: row.id, createdAt: row.createdAt, ...data } });
}

async function copyApplication(tx: TxClient, row: OrgMembershipProcess) {
    const closed = row.status === "ARCHIVED";
    if (row.signingRequestId === null) {
        if (closed && !hasSigningData(row)) return;
        await openApplicationRequest(tx, row);
        return;
    }
    const request = await tx.signingRequest.findUnique({ where: { id: row.signingRequestId } });
    if (!request) return;
    const columns = signingColumns(row);
    const closure = await applicationClosure(tx, row, request, columns.contractSignedAt);
    const before = requestStatus(request);
    const after = requestStatus({ ...closure, contractSignedAt: columns.contractSignedAt });
    await tx.signingRequest.update({
        where: { id: request.id },
        data: { ...ownerOf(row), ...columns, ...closure, ...(before === after ? {} : { stageEnteredAt: new Date() }) },
    });
}

/**
 * An application's request closes with it, unless it is unsigned and the household
 * still owes a re-sign now, when it stays open as the re-sign until
 * closeHeldResignRequests closes it. Reopening the application reopens it.
 */
async function applicationClosure(tx: TxClient, row: OrgMembershipProcess, request: SigningRequest, signedAt: Date | null): Promise<Closure> {
    if (row.status !== "ARCHIVED") return OPEN;
    if (request.archivedAt) return { archivedAt: request.archivedAt, archivedReason: request.archivedReason };
    if (signedAt === null && row.orgMembershipId !== null && await householdOwesResignNow(tx, row.orgMembershipId)) return OPEN;
    return { archivedAt: row.archivedAt ?? new Date(), archivedReason: "APPLICATION_CLOSED" };
}

async function openApplicationRequest(tx: TxClient, row: OrgMembershipProcess) {
    const closed = row.status === "ARCHIVED";
    const closedAt = row.archivedAt ?? row.stageEnteredAt ?? row.createdAt;
    const request = await tx.signingRequest.create({
        data: {
            document: "MEMBERSHIP",
            ...ownerOf(row),
            ...signingColumns(row),
            ...(closed ? { archivedAt: closedAt, archivedReason: "APPLICATION_CLOSED" as const } : OPEN),
            createdAt: row.createdAt,
            stageEnteredAt: closed ? closedAt : (row.contractSignedAt ?? row.createdAt),
        },
    });
    await tx.orgMembershipProcess.update({ where: { id: row.id }, data: { signingRequestId: request.id } });
    await recordAudit(tx, systemActor("system:signing-request-open"), {
        action: "CREATE",
        tableName: "SigningRequest",
        affectedEntityId: request.id,
        newData: { applicationId: row.id, document: "MEMBERSHIP", orgMembershipId: row.orgMembershipId },
    });
}

/**
 * A person merge moves the requests that name the merged-away person to the kept one,
 * before the merged-away row is deleted. The caller holds the process rows that name
 * either person.
 */
export async function moveSigningRequestPeople(tx: TxClient, keepId: number, mergeId: number): Promise<void> {
    await tx.signingRequest.updateMany({ where: { subjectPersonId: mergeId }, data: { subjectPersonId: keepId } });
    await tx.signingRequest.updateMany({ where: { claimedById: mergeId }, data: { claimedById: keepId } });
    await tx.signingRequest.updateMany({ where: { signedById: mergeId }, data: { signedById: keepId } });
}
