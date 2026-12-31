/**
 * @jest-environment node
 */
/**
 * The Key Volunteer Agreement outside the role write: the caller's own status,
 * which signatures count against the adopted minimum, and who may act on an
 * agreement by hand. Adopting a version is agreementAdoption.integration.test.ts.
 */
import prisma from '@/lib/prisma';
import { POST as EXTERNAL_POST } from '@/app/api/membership-ops/applications/external/route';
import { getKeyVolunteerSelfStatus } from '@/lib/membership/keyVolunteer';
import { currentKvaVersion, hasSignedCurrentKva } from '@/lib/membership/keyVolunteerProcess';
import { getServerSession } from 'next-auth/next';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deletePeopleWithDependents, deleteProcessesWithDependents } from '@/test-helpers/membershipCleanup';
import { applicationTracks } from '@/test-helpers/applicationTracks';
import { householdWithLead } from '@/test-helpers/householdLead';

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

const TAG = 'kva-service-test';

function asSession(user: Record<string, unknown>) {
    (getServerSession as jest.Mock).mockResolvedValue({ user });
}

function externalAction(processId: number, action: string, extra: Record<string, string> = {}) {
    return EXTERNAL_POST(new Request('http://localhost:4000/api/membership-ops/applications/external', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ processId, action, ...extra }),
    }) as unknown as import('next/server').NextRequest);
}

const markContract = (processId: number) => externalAction(processId, 'mark-contract');

describe('Key Volunteer Agreement service', () => {
    let boardId: number;
    let sysadminId: number;
    let signedId: number;
    let openId: number;
    let staleOpenProcessId: number;
    let versionBefore: number;

    beforeAll(async () => {
        versionBefore = await currentKvaVersion(prisma);
        const person = async (name: string, roles: ('BOARD' | 'SYSADMIN' | 'KEY_VOLUNTEER')[] = []) => fixtureClient.person.create({
            data: {
                email: `${name}-${TAG}@example.com`, name, isBoardMember: roles.includes('BOARD'), isSysadmin: roles.includes('SYSADMIN'),
                householdId: await householdWithLead(fixtureClient, { name: `${TAG} ${name}` }),
                roles: { create: roles.map((role) => ({ role })) },
            },
        });
        boardId = (await person('board', ['BOARD'])).id;
        sysadminId = (await person('sysadmin', ['SYSADMIN'])).id;
        signedId = (await person('signed', ['KEY_VOLUNTEER'])).id;
        openId = (await person('open', ['KEY_VOLUNTEER'])).id;
        await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: signedId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'ACTIVE'), agreementVersion: versionBefore, contractSignedAt: new Date() },
        });
        staleOpenProcessId = (await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: openId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), agreementVersion: versionBefore, zohoEnvelopeId: `env-${TAG}` },
        })).id;
    });

    afterAll(async () => {
        const people = await prisma.person.findMany({ where: { email: { contains: TAG } }, select: { id: true, householdId: true } });
        const ids = people.map((p) => p.id);
        const opened = await prisma.orgMembershipProcess.findMany({ where: { subjectPersonId: { in: ids } }, select: { id: true } });
        await prisma.auditLog.deleteMany({
            where: { OR: [{ actorId: { in: ids } }, { tableName: 'OrgMembershipProcess', affectedEntityId: { in: opened.map((p) => p.id) } }] },
        });
        await deleteProcessesWithDependents(fixtureClient, { where: { id: { in: opened.map((p) => p.id) } } });
        await prisma.agreementDocumentVersion.deleteMany({ where: { adoptedById: { in: ids } } });
        await deletePeopleWithDependents(fixtureClient, { household: { householdMembers: { some: { id: { in: ids } } } } });
        await prisma.household.deleteMany({ where: { id: { in: people.map((p) => p.householdId) } } });
    });

    it('reports the caller\'s own open agreement', async () => {
        expect(await getKeyVolunteerSelfStatus(openId)).toMatchObject({
            personId: openId, owesSignature: true, agreementVersion: versionBefore, requestStarted: true,
        });
        expect(await getKeyVolunteerSelfStatus(signedId)).toMatchObject({ personId: signedId, owesSignature: false });
    });

    it('refuses a sysadmin recording a signature or attaching an envelope while a board exists', async () => {
        asSession({ id: sysadminId, isSysadmin: true });
        expect((await markContract(staleOpenProcessId)).status).toBe(403);
        expect((await externalAction(staleOpenProcessId, 'set-envelope', { envelopeId: `other-${TAG}` })).status).toBe(403);
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: staleOpenProcessId } })).toMatchObject({
            status: 'PENDING_EXTERNAL_ACTION', contractSignedAt: null, zohoEnvelopeId: `env-${TAG}`,
        });
    });

    it('lets a sysadmin reset signing on a Key Volunteer Agreement', async () => {
        asSession({ id: sysadminId, isSysadmin: true });
        const res = await externalAction(staleOpenProcessId, 'reset-signing', { reason: 'signer asked for a fresh link' });
        expect(res.status).toBe(200);
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: staleOpenProcessId } })).toMatchObject({
            status: 'PENDING_EXTERNAL_ACTION', zohoEnvelopeId: null,
        });
    });

    it('refuses a board member acting on the agreement of someone in their own household, with no mutation', async () => {
        const { householdId } = await prisma.person.findUniqueOrThrow({ where: { id: signedId }, select: { householdId: true } });
        const insider = await fixtureClient.person.create({
            data: { email: `insider-${TAG}@example.com`, name: 'insider', isBoardMember: true, householdId, roles: { create: { role: 'BOARD' } } },
        });
        const { id: processId } = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: signedId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), agreementVersion: versionBefore, zohoEnvelopeId: `household-${TAG}` },
        });
        const before = await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } });
        // Ordered so each action is still allowed after the ones before it.
        const actions: [string, Record<string, string>][] = [
            ['set-envelope', { envelopeId: `replaced-${TAG}` }],
            ['reset-signing', { reason: 'signer asked for a fresh link' }],
            ['mark-contract', {}],
        ];

        asSession({ id: insider.id, isBoardMember: true });
        for (const [action, extra] of actions) {
            const res = await externalAction(processId, action, extra);
            expect({ action, status: res.status, body: await res.json() }).toEqual({
                action, status: 403, body: { error: expect.stringContaining('your own household') },
            });
            expect(await prisma.orgMembershipProcess.findUniqueOrThrow({ where: { id: processId } })).toEqual(before);
        }

        asSession({ id: boardId, isBoardMember: true });
        for (const [action, extra] of actions) {
            expect({ action, status: (await externalAction(processId, action, extra)).status }).toEqual({ action, status: 200 });
        }
    });

    it('counts a signature at or above the adopted minimum, and opens agreements at the current version', async () => {
        const adopt = (version: number, minimumVersion: number) => prisma.agreementDocumentVersion.create({
            data: {
                document: 'KEY_VOLUNTEER', version, minimumVersion, s3Key: `agreements/key-volunteer/${version}.pdf`,
                sha256: 'a'.repeat(64), byteSize: 1, pageCount: 1, adoptedById: boardId, note: TAG,
            },
        });
        await adopt(versionBefore + 1, versionBefore);
        expect(await currentKvaVersion(prisma)).toBe(versionBefore + 1);
        expect(await hasSignedCurrentKva(prisma, signedId)).toBe(true);

        await adopt(versionBefore + 2, versionBefore + 2);
        expect(await hasSignedCurrentKva(prisma, signedId)).toBe(false);
    });

    it('a board member records an agreement signed by hand, at the current version', async () => {
        const open = await fixtureClient.orgMembershipProcess.create({
            data: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: signedId, ...applicationTracks('KEY_VOLUNTEER_AGREEMENT', 'PENDING_EXTERNAL_ACTION'), agreementVersion: versionBefore },
        });
        asSession({ id: boardId, isBoardMember: true });
        expect((await markContract(open.id)).status).toBe(200);
        expect(await prisma.orgMembershipProcess.findUnique({ where: { id: open.id } })).toMatchObject({
            status: 'ACTIVE', zohoSignerPersonId: null, signatureSource: 'BOARD_RECORDED', agreementVersion: versionBefore + 2, agreementSha256: null,
        });
        expect(await hasSignedCurrentKva(prisma, signedId)).toBe(true);
    });
});
