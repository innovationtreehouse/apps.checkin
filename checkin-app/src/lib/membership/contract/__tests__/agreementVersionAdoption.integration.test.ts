/**
 * @jest-environment node
 */
import { fixtureClient, type FixtureTx } from "@/lib/dev/fixtureClient";
import {
    AdoptionRefused,
    FIRST_VERSIONS,
    adoptAgreementVersions,
    type AdoptedFile,
    type AdoptionResult,
} from "@/lib/membership/contract/agreementVersionAdoption";

import { TEST_MEMBERSHIP_YEAR } from "@/test-helpers/membershipYear";
import { applicationTracks } from "@/test-helpers/applicationTracks";
/**
 * The adoption transaction against a real Postgres. Every step runs inside one
 * transaction the test rolls back, so the worker's database is left as it was.
 */

const TAG = "agreement-version-adoption-test";
const FILES: AdoptedFile[] = FIRST_VERSIONS.map((f) => ({
    ...f,
    sha256: (f.document === "MEMBERSHIP" ? "7" : "2").repeat(64),
    byteSize: 1234,
    pageCount: 4,
}));

class RolledBack extends Error {}

async function inRolledBackTransaction(fn: (tx: FixtureTx) => Promise<void>): Promise<void> {
    await expect(
        fixtureClient.$transaction(async (tx) => {
            await fn(tx);
            throw new RolledBack();
        }, { timeout: 60_000 }),
    ).rejects.toBeInstanceOf(RolledBack);
}

describe("adoptAgreementVersions (integration)", () => {
    it("adopts both versions, renumbers KVA rows and records every signature's source", async () => {
        await inRolledBackTransaction(async (tx) => {
            // Rows earlier suites left at later KVA versions would make the run refuse.
            await tx.orgMembershipProcess.updateMany({ where: { kind: "KEY_VOLUNTEER_AGREEMENT", agreementVersion: { gt: 2 } }, data: { agreementVersion: 1 } });

            const household = await tx.household.create({ data: { name: `${TAG} household` } });
            const person = (name: string) =>
                tx.person.create({ data: { name: `${TAG} ${name}`, email: `${name}-${TAG}@example.com`, householdId: household.id } });
            const board = await person("board");
            await tx.personRole.create({ data: { personId: board.id, role: "BOARD" } });

            const now = new Date();
            const agreement = async (
                name: string,
                kind: "KEY_VOLUNTEER_AGREEMENT" | "PERSON_AGREEMENT",
                signed: boolean,
                zohoEnvelopeId: string | null,
            ) => {
                const subject = await person(name);
                return tx.orgMembershipProcess.create({
                    data: {
                        membershipYear: TEST_MEMBERSHIP_YEAR,
                        kind,
                        subjectPersonId: subject.id,
                        ...applicationTracks(kind, signed ? "ACTIVE" : "PENDING_EXTERNAL_ACTION"),
                        agreementVersion: kind === "KEY_VOLUNTEER_AGREEMENT" ? 1 : null,
                        contractSignedAt: signed ? now : null,
                        zohoEnvelopeId,
                        stageEnteredAt: now,
                    },
                });
            };
            const grandfathered = await agreement("kva-grandfathered", "KEY_VOLUNTEER_AGREEMENT", true, null);
            await tx.auditLog.create({
                data: { actorId: 0, actorSystem: "migration:key-volunteer-grandfather", action: "CREATE", tableName: "OrgMembershipProcess", affectedEntityId: grandfathered.id },
            });
            const boardRecorded = await agreement("kva-board", "KEY_VOLUNTEER_AGREEMENT", true, `${TAG}-env-1`);
            await tx.auditLog.create({
                data: {
                    actorId: board.id,
                    action: "EDIT",
                    tableName: "OrgMembershipProcess",
                    affectedEntityId: boardRecorded.id,
                    newData: { contractSignedAt: true, status: "ACTIVE", zohoSignerPersonId: null },
                },
            });
            const zoho = await agreement("kva-zoho", "KEY_VOLUNTEER_AGREEMENT", true, `${TAG}-env-2`);
            await tx.auditLog.create({
                data: { actorId: 0, actorSystem: "webhook:zoho-contract", action: "EDIT", tableName: "OrgMembershipProcess", affectedEntityId: zoho.id, newData: { contractSignedAt: true, status: "ACTIVE" } },
            });
            const kvaOpen = await agreement("kva-open", "KEY_VOLUNTEER_AGREEMENT", false, null);
            const personSigned = await agreement("pa-signed", "PERSON_AGREEMENT", true, `${TAG}-env-3`);
            const personOpen = await agreement("pa-open", "PERSON_AGREEMENT", false, null);

            const result = await adoptAgreementVersions(tx, { files: FILES, adoptedById: board.id, production: true });
            expect(result.outcome).toBe("adopted");

            const versions = await tx.agreementDocumentVersion.findMany({ orderBy: { document: "asc" } });
            expect(versions.map((v) => [v.document, v.version, v.minimumVersion, v.s3Key, v.sha256, v.adoptedById])).toEqual([
                ["MEMBERSHIP", 7, 7, "agreements/membership/7.pdf", "7".repeat(64), board.id],
                ["KEY_VOLUNTEER", 2, 2, "agreements/key-volunteer/2.pdf", "2".repeat(64), board.id],
            ]);

            const rows = await tx.orgMembershipProcess.findMany({
                where: { id: { in: [grandfathered.id, boardRecorded.id, zoho.id, kvaOpen.id, personSigned.id, personOpen.id] } },
                select: { id: true, agreementVersion: true, signatureSource: true, agreementSha256: true },
            });
            const byId = new Map(rows.map((r) => [r.id, r]));
            expect(byId.get(grandfathered.id)).toMatchObject({ agreementVersion: 2, signatureSource: "GRANDFATHERED" });
            expect(byId.get(boardRecorded.id)).toMatchObject({ agreementVersion: 2, signatureSource: "BOARD_RECORDED" });
            expect(byId.get(zoho.id)).toMatchObject({ agreementVersion: 2, signatureSource: "ZOHO" });
            expect(byId.get(kvaOpen.id)).toMatchObject({ agreementVersion: 2, signatureSource: null });
            expect(byId.get(personSigned.id)).toMatchObject({ agreementVersion: 7, signatureSource: "ZOHO" });
            expect(byId.get(personOpen.id)).toMatchObject({ agreementVersion: null, signatureSource: null });
            expect(rows.every((r) => r.agreementSha256 === null)).toBe(true);

            const adopted = [grandfathered.id, boardRecorded.id, zoho.id, kvaOpen.id, personSigned.id];
            const requests = await tx.signingRequest.findMany({
                where: { id: { in: adopted } },
                select: { id: true, agreementVersion: true, signatureSource: true },
                orderBy: { id: "asc" },
            });
            expect(requests).toEqual(rows.filter((r) => adopted.includes(r.id)).sort((a, b) => a.id - b.id)
                .map(({ id, agreementVersion, signatureSource }) => ({ id, agreementVersion, signatureSource })));

            const audits = await tx.auditLog.findMany({
                where: { actorSystem: "migration:agreement-document-versions", tableName: "OrgMembershipProcess", affectedEntityId: personSigned.id },
            });
            expect(audits.map((a) => a.newData)).toEqual([{ agreementVersion: 7, signatureSource: "ZOHO" }]);

            const again: AdoptionResult = await adoptAgreementVersions(tx, { files: FILES, adoptedById: board.id, production: true });
            expect(again).toEqual({ outcome: "already-adopted" });

            const changed = FILES.map((f) => (f.document === "MEMBERSHIP" ? { ...f, sha256: "f".repeat(64) } : f));
            await expect(adoptAgreementVersions(tx, { files: changed, adoptedById: board.id, production: true })).rejects.toBeInstanceOf(AdoptionRefused);
        });
    });

    it("refuses once a Key Volunteer Agreement is past the version it adopts, changing no signature", async () => {
        await inRolledBackTransaction(async (tx) => {
            const household = await tx.household.create({ data: { name: `${TAG} household 3` } });
            const board = await tx.person.create({ data: { name: `${TAG} board 3`, email: `board-3-${TAG}@example.com`, householdId: household.id } });
            await tx.personRole.create({ data: { personId: board.id, role: "BOARD" } });
            const signed = (agreementVersion: number) => tx.orgMembershipProcess.create({
                data: {
                    kind: "KEY_VOLUNTEER_AGREEMENT",
                    subjectPersonId: board.id,
                    ...applicationTracks("KEY_VOLUNTEER_AGREEMENT", "ACTIVE"),
                    agreementVersion,
                    contractSignedAt: new Date(),
                },
            });
            const older = await signed(1);
            await signed(3);

            await expect(adoptAgreementVersions(tx, { files: FILES, adoptedById: board.id, production: true })).rejects.toThrow(/moved past 2/);

            expect(await tx.agreementDocumentVersion.count()).toBe(0);
            expect(await tx.orgMembershipProcess.findUniqueOrThrow({ where: { id: older.id } })).toMatchObject({ agreementVersion: 1, signatureSource: null });
        });
    });

    it("refuses an adopter who is not on the Board", async () => {
        await inRolledBackTransaction(async (tx) => {
            const household = await tx.household.create({ data: { name: `${TAG} household 2` } });
            const member = await tx.person.create({ data: { name: `${TAG} member`, email: `member-${TAG}@example.com`, householdId: household.id } });
            await expect(adoptAgreementVersions(tx, { files: FILES, adoptedById: member.id, production: false })).rejects.toThrow(
                /is not a Board member/,
            );
            expect(await tx.agreementDocumentVersion.count()).toBe(0);
        });
    });
});
