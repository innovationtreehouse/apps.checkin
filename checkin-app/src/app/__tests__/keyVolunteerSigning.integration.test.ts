/**
 * @jest-environment node
 */
/**
 * A Key Volunteer signing their own agreement: the signing service is asked for a
 * request only when they first choose to sign, and their signature alone settles it.
 * The signing service and the agreement PDF are mocked; the database is real.
 */
import prisma from '@/lib/prisma';
import * as zoho from '@/lib/membership/contract/zohoClient';
import { GET as STATUS } from '@/app/api/membership/key-volunteer/route';
import { POST as SIGN } from '@/app/api/membership/key-volunteer/sign/route';
import { POST as SYNC } from '@/app/api/membership/key-volunteer/sync/route';
import { setRoleFlag } from '@/lib/roles';
import { hasSignedCurrentKva } from '@/lib/membership/keyVolunteerProcess';
import { fixtureClient } from '@/lib/dev/fixtureClient';
import { deletePeopleWithDependents } from '@/test-helpers/membershipCleanup';
import { signedIn } from '@/test-helpers/signedIn';
import { getServerSession } from 'next-auth/next';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/membership/contract/agreementDocument', () => ({
    ...jest.requireActual('@/lib/membership/contract/agreementDocument'),
    loadCurrentAgreementVersion: jest.fn().mockResolvedValue({ pdf: Buffer.from('%PDF-1.4'), version: 7, lastPageNo: 0, pageWidth: 612, pageHeight: 792 }),
    // The stub is not a real PDF, so it cannot be watermarked.
    stampWatermark: jest.fn(async (pdf) => pdf),
}));
jest.mock('@/lib/membership/contract/zohoClient', () => ({
    ZohoError: class ZohoError extends Error {},
    getAccessToken: jest.fn().mockResolvedValue('tok'),
    createRequest: jest.fn().mockResolvedValue({ requestId: 'KVA-REQ-1', actionId: 'KVA-ACT-1', documentId: 'KVA-DOC-1' }),
    submitRequest: jest.fn().mockResolvedValue(undefined),
    getEmbeddedSignUrl: jest.fn().mockResolvedValue('https://sign.example.com/embed/kva'),
    getRequestStatus: jest.fn().mockResolvedValue('in_progress'),
    recallRequest: jest.fn().mockResolvedValue(undefined),
}));

const TAG = 'kva-signing-test';
const ZOHO_ENV = ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN'] as const;
const req = (path = '', method = 'POST') => new Request(`http://localhost:4000/api/membership/key-volunteer${path}`, { method }) as never;

describe('signing a Key Volunteer Agreement', () => {
    const savedEnv = ZOHO_ENV.map((name) => [name, process.env[name]] as const);
    let personId: number;

    const agreement = () => prisma.orgMembershipProcess.findFirstOrThrow({ where: { kind: 'KEY_VOLUNTEER_AGREEMENT', subjectPersonId: personId } });

    async function wipe() {
        const households = (await prisma.household.findMany({ where: { name: { contains: TAG } }, select: { id: true } })).map((h) => h.id);
        const people = (await prisma.person.findMany({ where: { householdId: { in: households } }, select: { id: true } })).map((p) => p.id);
        await prisma.auditLog.deleteMany({ where: { actorId: { in: people } } });
        await deletePeopleWithDependents(fixtureClient, { id: { in: people } });
        await prisma.household.deleteMany({ where: { id: { in: households } } });
    }

    beforeAll(() => {
        for (const name of ZOHO_ENV) process.env[name] = 'test';
    });

    beforeEach(async () => {
        await wipe();
        jest.clearAllMocks();
        const { id: householdId } = await prisma.household.create({ data: { name: `Family ${TAG}` } });
        personId = (await fixtureClient.person.create({
            data: { ...signedIn(), name: 'Key Volunteer', email: `volunteer-${TAG}@example.com`, householdId, isHouseholdLead: true, isDeclaredAdult: true },
        })).id;
        (getServerSession as jest.Mock).mockResolvedValue({ user: { id: personId } });
        await setRoleFlag(prisma, personId, 'isKeyVolunteer', true, { system: 'system:dev-seed' });
    });

    afterAll(async () => {
        await wipe();
        for (const [name, value] of savedEnv) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        await prisma.$disconnect();
    });

    it('makes the signing request when they first choose to sign, not at the grant or on a look, and only once', async () => {
        const looked = await STATUS(req('', 'GET'));
        expect(await looked.json()).toMatchObject({ owesSignature: true, requestStarted: false });
        expect(zoho.createRequest).not.toHaveBeenCalled();
        expect(await agreement()).toMatchObject({ zohoEnvelopeId: null, zohoActionId: null });

        const first = await SIGN(req('/sign'));
        expect(first.status).toBe(200);
        expect(await first.json()).toMatchObject({ signUrl: 'https://sign.example.com/embed/kva' });
        expect(zoho.createRequest).toHaveBeenCalledTimes(1);
        expect(await agreement()).toMatchObject({ zohoEnvelopeId: 'KVA-REQ-1', zohoActionId: 'KVA-ACT-1' });

        expect((await SIGN(req('/sign'))).status).toBe(200);
        expect(zoho.createRequest).toHaveBeenCalledTimes(1);
    });

    it('is settled by their signature alone', async () => {
        expect((await SIGN(req('/sign'))).status).toBe(200);
        expect(await hasSignedCurrentKva(prisma, personId)).toBe(false);

        (zoho.getRequestStatus as jest.Mock).mockResolvedValueOnce('completed');
        const synced = await SYNC(req('/sync'));
        expect(synced.status).toBe(200);
        expect(await synced.json()).toMatchObject({ owesSignature: false });

        expect(await agreement()).toMatchObject({ status: 'ACTIVE', contractSignedAt: expect.any(Date), zohoSignerPersonId: personId });
        expect(await hasSignedCurrentKva(prisma, personId)).toBe(true);
    });
});
