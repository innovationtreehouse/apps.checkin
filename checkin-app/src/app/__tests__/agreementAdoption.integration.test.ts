/**
 * @jest-environment node
 */
/**
 * The Board adopting agreement versions against a real database: the preview,
 * the fingerprint confirmation, cancelling requests below a raised minimum, the
 * KVA and membership "now" fan-outs, the needs-to-re-sign list, and a household's
 * re-sign settling on its signature, the Board recording a paper re-sign from
 * the list through the Applications route, and the nightly file check with the System
 * status rows it feeds, and the Board changing a minimum without a new file. A
 * request recording no version counts as the version in use before any adoption.
 * The file read is mocked; S3 is not reached.
 */
import prisma from '@/lib/prisma';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { adoptAgreementVersion, AgreementAdoptionError, changeAgreementMinimum } from '@/lib/membership/agreementAdoption';
import { agreementMinimum } from '@/lib/membership/agreementVersions';
import { listAgreementResign } from '@/lib/membership/agreementResign';
import { markContractSigned } from '@/lib/membership/external';
import { POST as BOARD_EXTERNAL } from '@/app/api/membership-ops/applications/external/route';
import { getServerSession } from 'next-auth/next';
import { getIntakeState } from '@/lib/membership/intake';
import { kvaMinimumVersion } from '@/lib/membership/keyVolunteerProcess';
import { openPersonAgreement } from '@/lib/membership/personAgreementTriggers';
import { liveMembershipYear } from '@/lib/programYear';
import { setMembershipYearBoundary } from '@/test-helpers/boardSettings';
import { readAgreementFile, readAgreementObject } from '@/lib/membership/contract/agreementVersionFile';
import { agreementVersionChecks, checkAgreementFiles, currentAgreementFileFailures, AGREEMENT_FILE_SOURCE } from '@/lib/membership/agreementFileCheck';
import type { PersonRoleKind } from '@/generated/prisma/client';
import { Client } from 'pg';
import { TEST_MEMBERSHIP_YEAR } from '@/test-helpers/membershipYear';
import { deleteMembershipsWithDependents, deletePeopleWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/membership/contract/agreementVersionFile', () => ({
    ...jest.requireActual('@/lib/membership/contract/agreementVersionFile'),
    readAgreementFile: jest.fn(),
    readAgreementObject: jest.fn(),
}));

const TAG = 'agreement-adoption-test';
const signedIn = (id: number, isBoardMember: boolean) =>
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id, isSysadmin: false, isBoardMember } });
const recordPaper = (processId: number) => BOARD_EXTERNAL(new Request('http://localhost:4000/api/membership-ops/applications/external', {
    method: 'POST',
    body: JSON.stringify({ processId, action: 'mark-contract' }),
}) as never);
const readFile = readAgreementFile as jest.Mock;
const fileWith = (sha256: string) => ({ ok: true, facts: { sha256, byteSize: 1234, pageCount: 3 } });
// The two Key Volunteers also hold other roles, which a KVA raise must leave alone.
const KVA_SIGNED_FLAGS = { isKeyholder: true, isBackgroundCheckReviewer: true };
const KVA_SIGNED_ROLES: PersonRoleKind[] = ['KEY_VOLUNTEER', 'KEYHOLDER', 'BG_REVIEWER'];
const KVA_OPEN_FLAGS = { isKeyholder: true };
const KVA_OPEN_ROLES: PersonRoleKind[] = ['KEY_VOLUNTEER', 'KEYHOLDER'];

describe('adopting an agreement version', () => {
    let boardId: number;
    let kvaSignedId: number;
    let kvaOpenId: number;
    let staleKvaId: number;
    let leadAId: number;
    let childAId: number;
    let membershipAId: number;
    let membershipBId: number;
    let renewalBId: number;
    let restoreBoardSettings: () => Promise<void> = async () => {};
    // A re-sign is for a membership year: the live one, which household A has paid for.
    let liveYear: number;

    beforeAll(async () => {
        restoreBoardSettings = await setMembershipYearBoundary();
        liveYear = liveMembershipYear(new Date('2000-09-01T00:00:00Z'), new Date()) ?? 0;
        const person = (name: string, data: Record<string, unknown> = {}, roles: PersonRoleKind[] = []) => fixtureClient.person.create({
            data: {
                email: `${name}-${TAG}@example.com`, name, isBoardMember: roles.includes('BOARD'),
                isHouseholdLead: true,
                household: { create: { name: `${TAG} ${name}` } },
                roles: { create: roles.map((role) => ({ role })) },
                ...data,
            },
        });
        boardId = (await person('board', {}, ['BOARD'])).id;
        kvaSignedId = (await person('kva-signed', KVA_SIGNED_FLAGS, KVA_SIGNED_ROLES)).id;
        kvaOpenId = (await person('kva-open', KVA_OPEN_FLAGS, KVA_OPEN_ROLES)).id;
        await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: kvaSignedId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'ACTIVE'), agreementVersion: 2, contractSignedAt: new Date() },
        });
        staleKvaId = (await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: kvaOpenId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), agreementVersion: 2, zohoEnvelopeId: `kva-env-${TAG}` },
        })).id;

        // Household A: signed its renewal at 7; an adult child signed their own at 7.
        const leadA = await person('lead-a', { isHouseholdLead: true });
        leadAId = leadA.id;
        membershipAId = (await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: leadA.householdId, status: 'ACTIVE' } })).id;
        await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'RENEWAL', orgMembershipId: membershipAId, ...applicationTracks('RENEWAL', 'ACTIVE'), agreementVersion: 7, contractSignedAt: new Date(), bgClearedAt: new Date(), paidAt: new Date(), membershipYear: liveYear, appliesToYear: liveYear },
        });
        childAId = (await fixtureClient.person.create({
            data: { email: `child-a-${TAG}@example.com`, name: 'child-a', householdId: leadA.householdId, isDeclaredAdult: true },
        })).id;
        await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', subjectPersonId: childAId, ...applicationTracks('PERSON_AGREEMENT', 'ACTIVE'), agreementVersion: 7, membershipYear: liveYear, contractSignedAt: new Date(), stageEnteredAt: new Date() },
        });

        // Household B: signed at 7 when it joined, now mid-renewal with a request at 7.
        const leadB = await person('lead-b', { isHouseholdLead: true });
        membershipBId = (await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: leadB.householdId, status: 'ACTIVE' } })).id;
        await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'INITIAL', membershipYear: TEST_MEMBERSHIP_YEAR, orgMembershipId: membershipBId, ...applicationTracks('INITIAL', 'ACTIVE'), agreementVersion: 7, contractSignedAt: new Date(), bgClearedAt: new Date(), paidAt: new Date() },
        });
        renewalBId = (await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'RENEWAL', membershipYear: TEST_MEMBERSHIP_YEAR, orgMembershipId: membershipBId, ...applicationTracks('RENEWAL', 'PENDING_EXTERNAL_ACTION'), agreementVersion: 7, zohoEnvelopeId: `renewal-env-${TAG}`, zohoActionId: 'action' },
        })).id;
    });

    afterAll(async () => {
        const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
        const ids = people.map((p) => p.id);
        const created = await prisma.auditLog.findMany({ where: { actorId: { in: ids }, tableName: 'OrgMembershipProcess', action: 'CREATE' }, select: { affectedEntityId: true } });
        const processes = await prisma.orgMembershipProcess.findMany({
            where: { OR: [{ subjectPersonId: { in: ids } }, { orgMembershipId: { in: [membershipAId, membershipBId] } }, { id: { in: created.map((c) => c.affectedEntityId) } }] },
            select: { id: true },
        });
        const processIds = processes.map((p) => p.id);
        await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { tableName: 'OrgMembershipProcess', affectedEntityId: { in: processIds } }] } });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: processIds } } });
        await prisma.agreementDocumentVersion.deleteMany({ where: { adoptedById: { in: ids } } });
        await prisma.agreementMinimumChange.deleteMany({ where: { changedById: { in: ids } } });
        await prisma.integrationErrorLog.deleteMany({ where: { source: AGREEMENT_FILE_SOURCE } });
        await deleteMembershipsWithDependents(fixtureClient, { id: { in: [membershipAId, membershipBId] } });
        await deletePeopleWithDependents(fixtureClient, { id: { in: ids } });
        await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId) } } });
        await restoreBoardSettings();
    });

    beforeEach(() => readFile.mockReset());

    it('refuses before the version in use has been adopted', async () => {
        await expect(adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 1 })).rejects.toMatchObject({ code: 'not_set_up' });
        expect(readFile).not.toHaveBeenCalled();
    });

    it('previews the next version from its file without recording it', async () => {
        await prisma.agreementDocumentVersion.createMany({
            data: [
                { document: 'MEMBERSHIP', version: 7, s3Key: 'agreements/membership/7.pdf', sha256: 'm7', byteSize: 1, pageCount: 3, minimumVersion: 7, adoptedById: boardId },
                { document: 'KEY_VOLUNTEER', version: 2, s3Key: 'agreements/key-volunteer/2.pdf', sha256: 'k2', byteSize: 1, pageCount: 2, minimumVersion: 2, adoptedById: boardId },
            ],
        });
        readFile.mockResolvedValue(fileWith('m8'));
        const preview = await adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 7, note: 'typo' });
        expect(readFile).toHaveBeenCalledWith('MEMBERSHIP', 'agreements/membership/8.pdf');
        expect(preview).toMatchObject({ adopted: false, previousMinimumVersion: 7, version: { version: 8, sha256: 'm8', pageCount: 3, minimumVersion: 7, resignTiming: null, adoptedAt: null } });
        expect(await prisma.agreementDocumentVersion.count({ where: { document: 'MEMBERSHIP', version: 8 } })).toBe(0);
    });

    it('refuses a confirmation whose file changed since the preview, and a missing file', async () => {
        readFile.mockResolvedValue(fileWith('m8-replaced'));
        await expect(adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 7, sha256: 'm8' })).rejects.toMatchObject({ code: 'file_changed' });
        readFile.mockResolvedValue({ ok: false, problem: 'missing', detail: 'No file at agreements/membership/8.pdf.' });
        await expect(adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 7 })).rejects.toBeInstanceOf(AgreementAdoptionError);
        expect(await prisma.agreementDocumentVersion.count({ where: { document: 'MEMBERSHIP', version: 8 } })).toBe(0);
    });

    it('a raised KVA minimum cancels requests below it and asks every Key Volunteer below it to sign', async () => {
        readFile.mockResolvedValue(fileWith('k3'));
        const result = await adoptAgreementVersion(boardId, { document: 'KEY_VOLUNTEER', minimumVersion: 3, sha256: 'k3' });
        expect(result).toMatchObject({ adopted: true, previousMinimumVersion: 2, version: { version: 3, minimumVersion: 3 } });
        expect(result.requestsCancelled).toBeGreaterThanOrEqual(1);

        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: staleKvaId } })).toMatchObject({ status: 'ARCHIVED' });
        for (const personId of [kvaSignedId, kvaOpenId]) {
            expect(await prisma.orgMembershipProcess.count({ where: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: personId, status: 'PENDING_EXTERNAL_ACTION', agreementVersion: 3 } })).toBe(1);
        }
        const row = await prisma.agreementDocumentVersion.findUniqueOrThrow({ where: { document_version: { document: 'KEY_VOLUNTEER', version: 3 } } });
        expect(await prisma.auditLog.count({ where: { actorId: boardId, tableName: 'AgreementDocumentVersion', affectedEntityId: row.id } })).toBe(2);
    });

    it('a raised KVA minimum leaves each Key Volunteer below it a keyholder, with every other role they held', async () => {
        const held = async (id: number) => {
            const p = await prisma.person.findUniqueOrThrow({ where: { id }, select: { isKeyholder: true, isBackgroundCheckReviewer: true, isBoardMember: true, isSysadmin: true, roles: { select: { role: true } } } });
            return { ...p, roles: p.roles.map((r) => r.role).sort() };
        };
        const unflagged = { isKeyholder: false, isBackgroundCheckReviewer: false, isBoardMember: false, isSysadmin: false };
        expect(await held(kvaSignedId)).toEqual({ ...unflagged, ...KVA_SIGNED_FLAGS, roles: [...KVA_SIGNED_ROLES].sort() });
        expect(await held(kvaOpenId)).toEqual({ ...unflagged, ...KVA_OPEN_FLAGS, roles: [...KVA_OPEN_ROLES].sort() });
    });

    it('a raised membership minimum with "re-sign now" asks households and adults below it, and lists them', async () => {
        readFile.mockResolvedValue(fileWith('m8'));
        const result = await adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 8, resignTiming: 'NOW', note: 'new waiver', sha256: 'm8' });
        expect(result).toMatchObject({ adopted: true, previousMinimumVersion: 7, version: { version: 8, resignTiming: 'NOW' } });

        // Household A owes a lead's re-sign; household B's renewal keeps its place and loses only its request.
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: membershipAId, kind: 'MEMBERSHIP_RESIGN', status: 'PENDING_EXTERNAL_ACTION' } })).toBe(1);
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: membershipBId, kind: 'MEMBERSHIP_RESIGN' } })).toBe(0);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: renewalBId } })).toMatchObject({
            status: 'PENDING_EXTERNAL_ACTION', zohoEnvelopeId: null, zohoActionId: null, agreementVersion: null,
        });
        // The adult child signs their own again.
        expect(await prisma.orgMembershipProcess.count({ where: { kind: 'PERSON_AGREEMENT', subjectPersonId: childAId, status: 'PENDING_EXTERNAL_ACTION' } })).toBe(1);

        const list = await listAgreementResign();
        const mine = list.filter((r) => r.householdName?.includes(TAG));
        const resignA = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { orgMembershipId: membershipAId, kind: 'MEMBERSHIP_RESIGN' } });
        const childAgreement = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'PERSON_AGREEMENT', subjectPersonId: childAId, status: 'PENDING_EXTERNAL_ACTION' } });
        expect(mine).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: 'HOUSEHOLD', householdName: `${TAG} lead-a`, signedVersion: 7, minimumVersion: 8, requestOpen: true, processId: resignA.id }),
            expect.objectContaining({ kind: 'HOUSEHOLD', householdName: `${TAG} lead-b`, signedVersion: 7, requestOpen: true, processId: renewalBId }),
            expect.objectContaining({ kind: 'PERSON', personId: childAId, signedVersion: 7, requestOpen: true, processId: childAgreement.id }),
        ]));
    });

    it("the Board records a paper re-sign from the list's process id; its own household and a non-Board caller are refused", async () => {
        const leadD = await fixtureClient.person.create({
            data: { email: `lead-d-${TAG}@example.com`, name: 'lead-d', isHouseholdLead: true, household: { create: { name: `${TAG} lead-d` } } },
        });
        const insider = await fixtureClient.person.create({
            data: { email: `insider-d-${TAG}@example.com`, name: 'insider-d', isBoardMember: true, householdId: leadD.householdId, roles: { create: [{ role: 'BOARD' }] } },
        });
        const membershipD = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: leadD.householdId, status: 'ACTIVE' } });
        try {
            await fixtureClient.orgMembershipProcess.create({
                data: { kind: 'RENEWAL', orgMembershipId: membershipD.id, ...applicationTracks('RENEWAL', 'ACTIVE'), agreementVersion: 7, contractSignedAt: new Date(), bgClearedAt: new Date(), paidAt: new Date(), membershipYear: liveYear, appliesToYear: liveYear },
            });
            const resign = await fixtureClient.orgMembershipProcess.create({
                data: { kind: 'MEMBERSHIP_RESIGN', orgMembershipId: membershipD.id, ...applicationTracks('MEMBERSHIP_RESIGN', 'PENDING_EXTERNAL_ACTION'), membershipYear: liveYear },
            });
            const rowD = async () => (await listAgreementResign()).find((r) => r.kind === 'HOUSEHOLD' && r.householdId === leadD.householdId);
            expect(await rowD()).toMatchObject({ requestOpen: true, processId: resign.id });

            signedIn(leadD.id, false);
            expect((await recordPaper(resign.id)).status).toBe(403);
            signedIn(insider.id, true);
            expect((await recordPaper(resign.id)).status).toBe(403);
            expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: resign.id } })).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null });

            signedIn(boardId, true);
            expect((await recordPaper(resign.id)).status).toBe(200);
            expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: resign.id } })).toMatchObject({
                status: 'ACTIVE', contractSignedAt: expect.any(Date), signatureSource: 'BOARD_RECORDED', agreementVersion: 8,
            });
            expect(await rowD()).toBeUndefined();
        } finally {
            await deleteProcessesWithDependents(fixtureClient, { where: { orgMembershipId: membershipD.id } });
            await deleteMembershipsWithDependents(fixtureClient, { id: membershipD.id });
        }
    });

    it('a household owing the "re-sign now" stays a member, its renewal untouched and nothing blocked', async () => {
        expect(await prisma.orgMembership.findUniqueOrThrow({ where: { id: membershipAId }, select: { status: true } })).toEqual({ status: 'ACTIVE' });
        const processes = await prisma.orgMembershipProcess.findMany({
            where: { orgMembershipId: membershipAId },
            orderBy: { id: 'asc' },
            select: { kind: true, status: true, agreementVersion: true, contractSignedAt: true, paidAt: true },
        });
        expect(processes).toEqual([
            { kind: 'RENEWAL', status: 'ACTIVE', agreementVersion: 7, contractSignedAt: expect.any(Date), paidAt: expect.any(Date) },
            { kind: 'MEMBERSHIP_RESIGN', status: 'PENDING_EXTERNAL_ACTION', agreementVersion: null, contractSignedAt: null, paidAt: null },
        ]);
        expect(await prisma.orgMembershipProcess.count({
            where: { status: 'BLOCKED', OR: [{ orgMembershipId: membershipAId }, { subjectPersonId: { in: [leadAId, childAId] } }] },
        })).toBe(0);
    });

    it('leaves off the list an adult whose household signed this year and then lapsed, as the fan-out asks no one there', async () => {
        const leadC = await fixtureClient.person.create({
            data: { email: `lead-c-${TAG}@example.com`, name: 'lead-c', isHouseholdLead: true, household: { create: { name: `${TAG} lead-c` } } },
        });
        const membershipC = await fixtureClient.orgMembership.create({ data: { memberSince: new Date("2026-01-01"), householdId: leadC.householdId, status: 'ACTIVE' } });
        try {
            // Its paid renewal for this year was closed, so the household has no paid year.
            await fixtureClient.orgMembershipProcess.create({
                data: { kind: 'RENEWAL', orgMembershipId: membershipC.id, ...applicationTracks('RENEWAL', 'ARCHIVED'), agreementVersion: 7, contractSignedAt: new Date(), paidAt: new Date(), membershipYear: liveYear, appliesToYear: liveYear },
            });
            const childC = await fixtureClient.person.create({
                data: { email: `child-c-${TAG}@example.com`, name: 'child-c', householdId: leadC.householdId, isDeclaredAdult: true },
            });
            await fixtureClient.orgMembershipProcess.create({
                data: { kind: 'PERSON_AGREEMENT', subjectPersonId: childC.id, ...applicationTracks('PERSON_AGREEMENT', 'ACTIVE'), agreementVersion: 7, membershipYear: liveYear, contractSignedAt: new Date(), stageEnteredAt: new Date() },
            });

            const people = (await listAgreementResign()).filter((r) => r.kind === 'PERSON').map((r) => r.personId);
            expect(people).toContain(childAId);
            expect(people).not.toContain(childC.id);
        } finally {
            await deleteProcessesWithDependents(fixtureClient, { where: { orgMembershipId: membershipC.id } });
            await deleteMembershipsWithDependents(fixtureClient, { id: membershipC.id });
        }
    });


    it('a lead signing the re-sign settles it on the signature alone and drops the household from the list', async () => {
        const resign = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { orgMembershipId: membershipAId, kind: 'MEMBERSHIP_RESIGN' } });
        await prisma.orgMembershipProcess.update({ where: { id: resign.id }, data: { agreementVersion: 8 } });
        await markContractSigned(resign.id, leadAId);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: resign.id } })).toMatchObject({ status: 'ACTIVE' });
        expect((await listAgreementResign()).some((r) => r.kind === 'HOUSEHOLD' && r.householdName === `${TAG} lead-a`)).toBe(false);
    });

    it('lowering the minimum opens and cancels nothing, and signatures back in range count again', async () => {
        readFile.mockResolvedValue(fileWith('m9'));
        const opened = await prisma.orgMembershipProcess.count();
        const result = await adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 7, sha256: 'm9' });
        expect(result).toMatchObject({ adopted: true, previousMinimumVersion: 8, requestsCancelled: 0, agreementsOpened: 0, version: { resignTiming: null } });
        expect(await prisma.orgMembershipProcess.count()).toBe(opened);
        expect((await listAgreementResign()).filter((r) => r.householdName?.includes(TAG) || r.personId === childAId)).toEqual([]);
    });

    it('the nightly check records a missing or changed file for System status, and the next run replaces the result', async () => {
        const readObject = readAgreementObject as jest.Mock;
        readObject.mockImplementation(async (key: string) => (key === 'agreements/membership/7.pdf' ? null : Buffer.from('replaced')));
        const first = await checkAgreementFiles();
        expect(first.failures).toBe(first.checked);
        const failures = await currentAgreementFileFailures();
        expect(failures).toEqual(expect.arrayContaining([
            expect.objectContaining({ document: 'MEMBERSHIP', version: 7, problem: 'missing' }),
            expect.objectContaining({ document: 'KEY_VOLUNTEER', version: 3, problem: 'changed' }),
        ]));
        const rows = await agreementVersionChecks();
        expect(rows.map((r) => [r.id, r.ok])).toEqual([['agreement-versions-membership', false], ['agreement-versions-key-volunteer', false]]);
        expect(rows[0].detail).toContain('Version 9 at agreements/membership/9.pdf, minimum 7.');

        readObject.mockRejectedValue(new Error('AccessDenied'));
        await checkAgreementFiles();
        expect((await currentAgreementFileFailures()).every((f) => f.problem === 'unreadable')).toBe(true);
    });

    it('raising a minimum refuses one at or below the current minimum, and one above the current version', async () => {
        for (const minimumVersion of [7, 6]) {
            await expect(changeAgreementMinimum(boardId, { document: 'MEMBERSHIP', minimumVersion })).rejects.toMatchObject({
                code: 'not_a_raise', status: 400, message: expect.stringContaining('A lower minimum is set only when adopting a new version'),
            });
        }
        await expect(changeAgreementMinimum(boardId, { document: 'MEMBERSHIP', minimumVersion: 10 })).rejects.toMatchObject({ code: 'invalid' });
        expect(await prisma.agreementMinimumChange.count({ where: { changedById: boardId } })).toBe(0);
    });

    it('a KVA request recording no version counts as version 2: kept by a minimum of 2, cancelled by 3', async () => {
        const kvaUnstampedId = (await fixtureClient.person.create({
            data: {
                email: `kva-unstamped-${TAG}@example.com`, name: 'kva-unstamped',
                isHouseholdLead: true,
                household: { create: { name: `${TAG} kva-unstamped` } },
                roles: { create: [{ role: 'KEY_VOLUNTEER' }] },
            },
        })).id;
        const unstamped = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: kvaUnstampedId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), zohoEnvelopeId: `kva-unstamped-env-${TAG}` },
        });

        // A lower minimum comes only with an adoption.
        readFile.mockResolvedValue(fileWith('k4'));
        const lowered = await adoptAgreementVersion(boardId, { document: 'KEY_VOLUNTEER', minimumVersion: 2, sha256: 'k4' });
        expect(lowered).toMatchObject({ adopted: true, previousMinimumVersion: 3, requestsCancelled: 0, agreementsOpened: 0 });
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: unstamped.id } })).toMatchObject({ status: 'PENDING_EXTERNAL_ACTION' });

        const raised = await changeAgreementMinimum(boardId, { document: 'KEY_VOLUNTEER', minimumVersion: 3, note: 'stragglers' });
        expect(raised).toMatchObject({ previousMinimumVersion: 2, requestsCancelled: 1, agreementsOpened: 1, change: { minimumVersion: 3, resignTiming: null } });
        // A Key Volunteer's signature is judged against the raised minimum, not the adopted version's.
        expect(await kvaMinimumVersion(prisma)).toBe(3);
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: unstamped.id } })).toMatchObject({ status: 'ARCHIVED' });
        expect(await prisma.orgMembershipProcess.count({
            where: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: kvaUnstampedId, status: 'PENDING_EXTERNAL_ACTION', agreementVersion: 4 },
        })).toBe(1);

        const change = await prisma.agreementMinimumChange.findFirstOrThrow({ where: { document: 'KEY_VOLUNTEER', minimumVersion: 3 } });
        expect(await prisma.auditLog.count({ where: { actorId: boardId, tableName: 'AgreementMinimumChange', affectedEntityId: change.id } })).toBe(2);
    });

    it('raising the membership minimum with "re-sign now" clears a request recording no version and lists the households below', async () => {
        await prisma.orgMembershipProcess.update({ where: { id: renewalBId }, data: { zohoEnvelopeId: `renewal-env-2-${TAG}`, zohoActionId: 'action' } });
        const childAgreement = await prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'PERSON_AGREEMENT', subjectPersonId: childAId, status: 'PENDING_EXTERNAL_ACTION' } });
        await prisma.orgMembershipProcess.update({ where: { id: childAgreement.id }, data: { zohoEnvelopeId: `child-env-${TAG}`, zohoActionId: 'action', agreementVersion: 8 } });

        const result = await changeAgreementMinimum(boardId, { document: 'MEMBERSHIP', minimumVersion: 9, resignTiming: 'NOW' });
        expect(result).toMatchObject({ previousMinimumVersion: 7, change: { minimumVersion: 9, resignTiming: 'NOW' } });
        expect(result.requestsCancelled).toBeGreaterThanOrEqual(1);
        expect(await agreementMinimum(prisma, 'MEMBERSHIP')).toBe(9);

        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: renewalBId } })).toMatchObject({
            status: 'PENDING_EXTERNAL_ACTION', zohoEnvelopeId: null, agreementVersion: null,
        });
        expect(await prisma.orgMembershipProcess.count({ where: { orgMembershipId: membershipAId, kind: 'MEMBERSHIP_RESIGN', status: 'PENDING_EXTERNAL_ACTION' } })).toBe(1);

        // The adult's own agreement keeps its place and loses only its request, so their "Sign" shows at once and starts a request at the current version.
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: childAgreement.id } })).toMatchObject({
            status: 'PENDING_EXTERNAL_ACTION', zohoEnvelopeId: null, agreementVersion: null, signatureSource: null,
        });
        expect(await prisma.orgMembershipProcess.count({ where: { kind: 'PERSON_AGREEMENT', subjectPersonId: childAId, status: 'PENDING_EXTERNAL_ACTION' } })).toBe(1);
        expect((await getIntakeState(childAId)).personAgreement).toEqual({ personId: childAId, id: childAgreement.id, started: false, membershipYear: liveYear });

        const list = (await listAgreementResign()).filter((r) => r.householdName?.includes(TAG));
        expect(list).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: 'HOUSEHOLD', householdName: `${TAG} lead-a`, signedVersion: 8, minimumVersion: 9 }),
        ]));
    });

    it('an adoption after a minimum change sets the minimum again', async () => {
        readFile.mockResolvedValue(fileWith('m10'));
        const result = await adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 9, sha256: 'm10' });
        expect(result).toMatchObject({ adopted: true, previousMinimumVersion: 9, requestsCancelled: 0, version: { version: 10, minimumVersion: 9 } });
        expect(await agreementMinimum(prisma, 'MEMBERSHIP')).toBe(9);
    });

    it('a raise refuses when a version was adopted while it waited on the lock', async () => {
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        try {
            await holder.query('BEGIN');
            await holder.query("SELECT pg_advisory_xact_lock(hashtext('agreement-minimum:KEY_VOLUNTEER'))");
            const raise = changeAgreementMinimum(boardId, { document: 'KEY_VOLUNTEER', minimumVersion: 4 });
            const refused = expect(raise).rejects.toMatchObject({ code: 'minimum_changed', message: expect.stringContaining('Version 5') });
            await waitForBlocked(holder);
            // An adoption that keeps the minimum: only the current version moves.
            await holder.query(
                `INSERT INTO "AgreementDocumentVersion" (document, version, "s3Key", sha256, "byteSize", "pageCount", "minimumVersion", "adoptedById")
                 VALUES ('KEY_VOLUNTEER', 5, 'agreements/key-volunteer/5.pdf', 'k5', 1, 1, 3, $1)`,
                [boardId],
            );
            await holder.query('COMMIT');
            await refused;
        } finally {
            await holder.end();
        }
        expect(await prisma.agreementMinimumChange.count({ where: { document: 'KEY_VOLUNTEER', minimumVersion: 4 } })).toBe(0);
    });

    it('a raise locks the household membership row before the request it cancels, as lib/lockOrder.ts orders them', async () => {
        await prisma.orgMembershipProcess.update({ where: { id: renewalBId }, data: { agreementVersion: 9, zohoEnvelopeId: `renewal-env-2-${TAG}`, zohoActionId: 'action' } });
        const holder = new Client({ connectionString: process.env.DATABASE_URL });
        await holder.connect();
        try {
            await holder.query('BEGIN');
            await holder.query('SELECT id FROM "OrgMembership" WHERE id = $1 FOR UPDATE', [membershipBId]);
            const raise = changeAgreementMinimum(boardId, { document: 'MEMBERSHIP', minimumVersion: 10, resignTiming: 'NOW' });
            await waitForBlocked(holder);
            // The raise waits on the membership row without yet holding the request a person merge would lock after it.
            await expect(holder.query('SELECT id FROM "OrgMembershipProcess" WHERE id = $1 FOR UPDATE NOWAIT', [renewalBId])).resolves.toMatchObject({ rowCount: 1 });
            await holder.query('COMMIT');
            expect(await raise).toMatchObject({ changed: true, requestsCancelled: 1 });
        } finally {
            await holder.end();
        }
        expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: renewalBId } })).toMatchObject({ zohoEnvelopeId: null, agreementVersion: null });
    });

    it('a raise for the next renewal leaves an adult who signed this year at the re-sign-now floor alone', async () => {
        const lead = await prisma.person.findUniqueOrThrow({ where: { id: leadAId }, select: { householdId: true } });
        const adultId = (await fixtureClient.person.create({
            data: { email: `adult-d-${TAG}@example.com`, name: 'adult-d', householdId: lead.householdId, isDeclaredAdult: true },
        })).id;
        await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'PERSON_AGREEMENT', subjectPersonId: adultId, ...applicationTracks('PERSON_AGREEMENT', 'ACTIVE'), agreementVersion: 10, membershipYear: liveYear, contractSignedAt: new Date(), stageEnteredAt: new Date() },
        });
        readFile.mockResolvedValue(fileWith('m11'));
        await adoptAgreementVersion(boardId, { document: 'MEMBERSHIP', minimumVersion: 11, resignTiming: 'NEXT_RENEWAL', sha256: 'm11' });
        expect(await agreementMinimum(prisma, 'MEMBERSHIP')).toBe(11);

        // The nightly trigger asks again only below the highest "re-sign now" minimum (10), so this year's signature at 10 stands.
        expect(await openPersonAgreement(adultId, new Date(), liveYear)).toBeNull();
        expect(await prisma.orgMembershipProcess.count({ where: { kind: 'PERSON_AGREEMENT', subjectPersonId: adultId, status: 'PENDING_EXTERNAL_ACTION' } })).toBe(0);
    });
});

/** Waits until another backend of this database is waiting on a row lock. */
async function waitForBlocked(holder: Client) {
    for (let i = 0; i < 200; i++) {
        // Postgres caches pg_stat_activity for the transaction unless the snapshot is cleared.
        await holder.query('SELECT pg_stat_clear_snapshot()');
        const { rows } = await holder.query<{ blocked: number }>(
            `SELECT count(*)::int AS blocked FROM pg_stat_activity
             WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
        );
        if (rows[0].blocked >= 1) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('Never saw a backend waiting on a lock.');
}
