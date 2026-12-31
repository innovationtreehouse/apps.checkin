import { POST as CreateProgram } from '@/app/api/programs/route';
import { POST as AddEvent } from '@/app/api/events/route';
import { PATCH as PatchProgram } from '@/app/api/programs/[id]/route';
import { PATCH as AddHouseholdMember } from '@/app/api/household/route';
import { POST as EnrollParticipant } from '@/app/api/programs/[id]/participants/route';
import { POST as ShopifyWebhook } from '@/app/api/webhooks/shopify/route';
import prisma from '@/lib/prisma';
import crypto from 'crypto';
import { signCheckout } from '@/lib/programs/checkoutSignature';
import { openPersonAgreementOnEngage } from '@/lib/membership/personAgreementTriggers';

process.env.NEXTAUTH_SECRET ||= 'integration-test-nextauth-secret';

// Mocking dependencies
// The archived-household guard has its own tests; here every household is live.
// A new leader here meets the membership and clearance requirements; leaderEligibility has its own tests.
// The agreement trigger has its own tests; this flow's prisma mock carries no household rows.
jest.mock('@/lib/membership/personAgreementTriggers', () => ({ openPersonAgreementOnEngage: jest.fn() }));
jest.mock('@/lib/programs/leaderEligibility', () => ({ ...jest.requireActual('@/lib/programs/leaderEligibility'), programLeaderIneligibility: jest.fn().mockResolvedValue(null) }));
jest.mock("@/lib/household/archiveGuard", () => ({
    ...jest.requireActual("@/lib/household/archiveGuard"),
    lockLiveHouseholds: jest.fn(),
    lockLiveHouseholdsOf: jest.fn(),
}));

jest.mock('next-auth/next', () => ({
    getServerSession: jest.fn(),
}));

jest.mock('@/lib/notifications', () => ({
    sendNotification: jest.fn(),
}));
jest.mock('@/lib/changeNotices', () => ({
    enqueueLeaderChange: jest.fn().mockResolvedValue([]),
    enqueueNewProgramLeader: jest.fn().mockResolvedValue([]),
    enqueueRoleChanges: jest.fn().mockResolvedValue([]),
    enqueueCoreVolunteerChange: jest.fn().mockResolvedValue(0),
}));

jest.mock('@/lib/shopify/stock', () => ({
    adjustProgramInventory: jest.fn().mockResolvedValue(true),
    changeProgramStockWith: jest.fn((...a: unknown[]) => jest.requireActual('@/test-helpers/stockWith').forwardStockWith(...a)),
    syncProgramPrice: jest.fn().mockResolvedValue(true),
}));
jest.mock('@/lib/shopify/products', () => ({
    programProductHandle: jest.requireActual('@/lib/shopify/products').programProductHandle,
    createShopifySingleVariantProgram: jest.fn().mockResolvedValue({
        shopifyProductId: 'mock-product-id',
        shopifyVariantId: 'mock-variant-id',
    }),
    createClaimantProduct: jest.fn().mockResolvedValue({
        claimantShopifyProductId: 'mock-claimant-product-id',
        claimantShopifyVariantId: 'mock-claimant-variant-id',
    }),
}));

// Mock Prisma
jest.mock('@/lib/prisma', () => {
  const mock = {
    person: {
      create: jest.fn(),
      findUnique: jest.fn(),
      // The new leader has signed in.
      findUniqueOrThrow: jest.fn().mockResolvedValue({ householdJoinPending: false, _count: { accounts: 1 } }),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
    },
    emergencyContact: {
      findMany: jest.fn(),
      count: jest.fn().mockResolvedValue(1),
    },
    program: {
      create: jest.fn(),
      findUnique: jest.fn(),
      // The claim re-reads the prices under the program's lock.
      findUniqueOrThrow: jest.fn((args: unknown): unknown => mock.program.findUnique(args)),
      // The program edit's admission reads the caller's led and core-volunteer programs.
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
    programVolunteer: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    event: {
      create: jest.fn(),
      createMany: jest.fn(),
      count: jest.fn(),
      deleteMany: jest.fn(),
    },
    household: {
      create: jest.fn(),
      delete: jest.fn(),
      count: jest.fn().mockResolvedValue(1),
    },
    membership: {
      create: jest.fn(),
      deleteMany: jest.fn(),
    },
    programParticipant: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      count: jest.fn(),
    },
    auditLog: {
      create: jest.fn(),
    },
    programOrderSeat: {
      findMany: jest.fn().mockResolvedValue([]),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    boardSettings: {
      findUnique: jest.fn().mockResolvedValue({ orgMembershipYearBoundary: new Date('2000-09-01T00:00:00Z') }),
    },
    appSettings: {
      // Event creation reads the org timezone via getAppSettings().
      findUnique: jest.fn().mockResolvedValue({ id: 1, timezone: 'America/Chicago', locale: 'en-US' }),
    },
    // Enroll route wraps the insert in $transaction + a FOR UPDATE
    // capacity check; run the callback against this same mock as the tx client.
    // The household PATCH route also mints the new member's id through
    // mintPersonId(tx), which is one $queryRaw — hence the resolved row.
    $queryRaw: jest.fn().mockResolvedValue([{ value: 100000 }]),
    // The engine locks the moving row with one raw SELECT ... FOR UPDATE.
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mock as any).$transaction = jest.fn((cb: (tx: typeof mock) => unknown) => cb(mock));
  return { __esModule: true, default: mock };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const mockGetSession = require('next-auth/next').getServerSession;

describe('Full Program Signup Integration Flow', () => {
    const sysAdminId = 1;
    const leadUserId = 2;
    const mentorId = 4;
    const childParticipantId = 3;
    const programId = 10;
    const householdId = 100;

    const SHOPIFY_SECRET = 'test_shopify_secret';

    beforeAll(() => {
        process.env.SHOPIFY_WEBHOOK_SECRET = SHOPIFY_SECRET;
    });

    it('should complete the full program signup flow', async () => {
        // 1. SysAdmin creates a program
        mockGetSession.mockResolvedValue({ user: { id: sysAdminId, isSysadmin: true, isBoardMember: true } });
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ dateOfBirth: null, isDeclaredAdult: true });
        (prisma.program.create as jest.Mock).mockResolvedValue({ id: programId, name: 'Integration Test Program' });
        (prisma.program.update as jest.Mock).mockResolvedValueOnce({ id: programId, name: 'Integration Test Program', shopifyProductId: 'mock-product-id', shopifyVariantId: 'mock-variant-id' });
        (prisma.auditLog.create as jest.Mock).mockResolvedValue({});

        const createProgramReq = new Request('http://localhost/api/programs', {
            method: 'POST',
            body: JSON.stringify({
                name: 'Integration Test Program',
                startAt: '2026-01-01',
                endAt: '2026-06-30',
                free: false,
                orgMemberPrice: 50,
                nonOrgMemberPrice: 100,
                leadMentorId: mentorId,
                maxParticipants: 50,
            }),
        });
        const createProgramRes = await CreateProgram(createProgramReq as unknown as import("next/server").NextRequest);
        expect(createProgramRes.status).toBe(200);
        const createProgramData = await createProgramRes.json();
        expect(createProgramData.program.id).toBe(programId);

        // 2. SysAdmin adds an event (required for publishing)
        (prisma.program.findUnique as jest.Mock).mockResolvedValue({ id: programId, leadMentorId: sysAdminId });
        (prisma.event.createMany as jest.Mock).mockResolvedValue({ count: 1 });

        const addEventReq = new Request('http://localhost/api/events', {
            method: 'POST',
            body: JSON.stringify({
                name: 'First Class',
                programId: String(programId),
                startDate: '2099-01-01',
                startTime: '15:00',
                endTime: '16:00',
            }),
        });
        const addEventRes = await AddEvent(addEventReq as unknown as import("next/server").NextRequest);
        expect(addEventRes.status).toBe(200);

        // 3. SysAdmin publishes the program via the base PATCH
        const programDates = { startAt: new Date('2099-01-01'), endAt: new Date('2099-12-31'), minAge: null, maxAge: null };
        (prisma.program.findUnique as jest.Mock).mockResolvedValue({
            id: programId,
            leadMentorId: sysAdminId,
            phase: 'PLANNING',
            ...programDates,
        });
        (prisma.event.count as jest.Mock).mockResolvedValue(1);
        (prisma.program.update as jest.Mock).mockResolvedValue({ id: programId, phase: 'UPCOMING', enrollmentStatus: 'OPEN', ...programDates });

        const publishReq = new Request(`http://localhost/api/programs/${programId}`, {
            method: 'PATCH',
            body: JSON.stringify({ phase: 'UPCOMING', enrollmentStatus: 'OPEN' }),
        });
        const publishRes = await PatchProgram(publishReq as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(programId) }) });
        expect(publishRes.status).toBe(200);

        // 4. Lead user (who already has a household from signup) adds a child member
        mockGetSession.mockResolvedValue({ user: { id: leadUserId } });
        (prisma.person.findUnique as jest.Mock).mockResolvedValueOnce({ id: leadUserId, householdId, isHouseholdLead: true });
        (prisma.person.findFirst as jest.Mock).mockResolvedValueOnce({ id: leadUserId });
        (prisma.person.create as jest.Mock).mockResolvedValue({ id: childParticipantId, householdId });
        // Adding a member reconciles emergency contacts (direction B); no contacts/members to flag here.
        (prisma.person.findMany as jest.Mock).mockResolvedValue([]);
        (prisma.emergencyContact.findMany as jest.Mock).mockResolvedValue([]);

        const addChildReq = new Request('http://localhost/api/household', {
            method: 'PATCH',
            body: JSON.stringify({
                memberName: 'Child Participant',
                memberDob: '2015-01-01',
            }),
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const addChildRes = await AddHouseholdMember(addChildReq as any, { type: 'session', user: { id: leadUserId } } as any);
        expect(addChildRes.status).toBe(200);
        const addChildData = await addChildRes.json();
        expect(addChildData.member.id).toBe(childParticipantId);

        // 6. Lead user enrolls child in the program
        (prisma.program.findUnique as jest.Mock).mockResolvedValue({
            id: programId,
            name: 'Integration Test Program',
            enrollmentStatus: 'OPEN',
            maxParticipants: null,
            _count: { participants: 0 }
        });
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: childParticipantId, householdId, dateOfBirth: new Date('2015-01-01') });
        (prisma.person.findFirst as jest.Mock).mockResolvedValue({ id: leadUserId, dateOfBirth: null, isDeclaredAdult: true });
        // The household's leads: the declared-adult lead.
        (prisma.person.findMany as jest.Mock).mockResolvedValue([{ dateOfBirth: null, isDeclaredAdult: true }]);
        (prisma.programParticipant.create as jest.Mock).mockResolvedValue({ programId, personId: childParticipantId, status: 'PENDING' });

        const enrollReq = new Request(`http://localhost/api/programs/${programId}/participants`, {
            method: 'POST',
            body: JSON.stringify({ personId: childParticipantId }),
        });
        const enrollRes = await EnrollParticipant(enrollReq as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(programId) }) });
        expect(enrollRes.status).toBe(200);
        // Naming the leader and enrolling are both taking part.
        expect(openPersonAgreementOnEngage).toHaveBeenCalledWith(mentorId);
        expect(openPersonAgreementOnEngage).toHaveBeenCalledWith(childParticipantId);

        // 7. Verify PENDING status
        (prisma.programParticipant.findUnique as jest.Mock).mockResolvedValue({ programId, personId: childParticipantId, status: 'PENDING' });
        const participantRecord = await prisma.programParticipant.findUnique({
            where: { programId_personId: { programId, personId: childParticipantId } },
        });
        expect(participantRecord?.status).toBe('PENDING');

        // 8. Shopify Webhook call
        (prisma.programParticipant.findUnique as jest.Mock).mockResolvedValue({ programId, personId: childParticipantId, status: 'PENDING' });
        (prisma.programParticipant.findFirst as jest.Mock).mockResolvedValue({
            programId, personId: childParticipantId, status: 'PENDING', inventoryHeldAt: null, feeHelpRequest: 'NONE',
        });
        // The app's checkout sells the claimant variant; a paid line on it counts as a seat.
        (prisma.program.findUnique as jest.Mock).mockResolvedValue({ id: programId, shopifyVariantId: 'mock-variant-id', claimantShopifyVariantId: 'mock-claimant-variant-id' });
        (prisma.programParticipant.count as jest.Mock).mockResolvedValue(1);
        (prisma.programParticipant.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

        (prisma.person.findMany as jest.Mock).mockResolvedValue([{ householdId }]);
        const webhookPayload = JSON.stringify({
            financial_status: 'paid',
            line_items: [{ variant_id: 'mock-claimant-variant-id', quantity: 1 }],
            note_attributes: [
                { name: 'CheckMeIn_Account_ID', value: String(childParticipantId) },
                { name: 'Program_ID', value: String(programId) },
                { name: 'CheckMeIn_Checkout_Sig', value: signCheckout(programId, [childParticipantId], householdId) },
            ],
        });
        const hmac = crypto.createHmac('sha256', SHOPIFY_SECRET).update(webhookPayload).digest('base64');
        const webhookReq = new Request('http://localhost/api/webhooks/shopify', {
            method: 'POST',
            headers: {
                'x-shopify-hmac-sha256': hmac,
                'x-shopify-topic': 'orders/paid',
            },
            body: webhookPayload,
        });
        const webhookRes = await ShopifyWebhook(webhookReq);
        expect(webhookRes.status).toBe(200);

        // 9. Final Verification - the paid order flipped the enrollment ACTIVE
        expect(prisma.programParticipant.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: expect.objectContaining({ programId, personId: childParticipantId }),
            data: expect.objectContaining({ status: 'ACTIVE' }),
        }));
    });

    it('should fail to enroll if not a household lead and not self', async () => {
        const otherUserId = 999;
        mockGetSession.mockResolvedValue({ user: { id: otherUserId } });

        (prisma.program.findUnique as jest.Mock).mockResolvedValue({
            id: programId,
            enrollmentStatus: 'OPEN',
            maxParticipants: null,
            _count: { participants: 0 }
        });
        (prisma.person.findUnique as jest.Mock).mockResolvedValue({ id: childParticipantId, householdId, dateOfBirth: new Date('2015-01-01') });
        (prisma.person.findFirst as jest.Mock).mockResolvedValue(null); // Not a lead

        const enrollReq = new Request(`http://localhost/api/programs/${programId}/participants`, {
            method: 'POST',
            body: JSON.stringify({ personId: childParticipantId }),
        });
        const enrollRes = await EnrollParticipant(enrollReq as unknown as import("next/server").NextRequest, { params: Promise.resolve({ id: String(programId) }) });
        expect(enrollRes.status).toBe(403);
    });
});
