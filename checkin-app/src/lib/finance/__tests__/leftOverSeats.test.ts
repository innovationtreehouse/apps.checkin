/**
 * @jest-environment node
 *
 * Seats on a store order that nobody has taken are raised for the Board in every program
 * the order carries, and only while the order's money is in.
 */
import type { MirrorOrder } from '@/lib/shopifyRead/client';
import prisma from '@/lib/prisma';
import { activateProgramEnrollment } from '@/lib/programs/activateEnrollment';
import { raisePaymentException } from '../reconcile/exceptions';
import { reconcileForwardProgram } from '../reconcile/program';

jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        person: { findMany: jest.fn() },
        program: { findMany: jest.fn(), findUnique: jest.fn() },
        programParticipant: { findFirst: jest.fn(), findMany: jest.fn() },
        programOrderSeat: { findMany: jest.fn() },
        paymentException: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    },
}));
jest.mock('../reconcile/exceptions', () => ({ raisePaymentException: jest.fn() }));
jest.mock('@/lib/membership/boardAlerts', () => ({ enqueueBoardPaymentException: jest.fn() }));
jest.mock('@/lib/emailOutbox', () => ({ deliverOutbox: jest.fn() }));
jest.mock('@/lib/programs/activateEnrollment', () => ({ activateProgramEnrollment: jest.fn(), refuseReversedActivation: jest.fn() }));
jest.mock('@/lib/programs/memberDiscountCode', () => ({ unentitledMemberCodeUse: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
const mockLines: { now: { variantId: string; quantity: number; currentQuantity: number }[] } = { now: [] };
jest.mock('@/lib/shopifyRead/client', () => ({
    orderAttr: jest.requireActual('@/lib/shopifyRead/client').orderAttr,
    orderLines: jest.fn(async () => mockLines.now),
}));

const order: MirrorOrder = {
    orderGid: 'gid://shopify/Order/900', legacyId: '900', name: '#1042', customerEmail: null, financialStatus: 'PAID',
    totalCents: 10000, subtotalCents: 10000, totalRefundedCents: 0, discountCents: 0, discountCodes: [],
    processedAt: null, cancelledAt: null, updatedAt: new Date(), lastSyncedAt: new Date(), noteAttributes: null,
};
const robotics = { id: 7, name: 'Robotics', shopifyVariantId: 'V1', claimantShopifyVariantId: null };
const chess = { id: 8, name: 'Chess', shopifyVariantId: 'V2', claimantShopifyVariantId: null };

/** Someone took one Robotics seat on the order; `known` is the place the order is recorded on, if any. */
function seatTaken(known: { programId: number } | null) {
    (prisma.programParticipant.findFirst as jest.Mock).mockResolvedValue(known);
    (prisma.programParticipant.findMany as jest.Mock).mockResolvedValue(known ? [known] : []);
    (prisma.person.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.paymentException.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.program.findMany as jest.Mock).mockResolvedValue([robotics, chess]);
    (prisma.program.findUnique as jest.Mock).mockImplementation(async ({ where }: { where: { id: number } }) => [robotics, chess].find((p) => p.id === where.id) ?? null);
    (prisma.programOrderSeat.findMany as jest.Mock).mockImplementation(async ({ where }: { where: { programId: number } }) => (where.programId === 7 ? [{ personId: 41 }] : []));
}

beforeEach(() => jest.clearAllMocks());

describe('an order for one Robotics seat, taken, and one Chess seat, not taken', () => {
    beforeEach(() => {
        mockLines.now = [{ variantId: 'V1', quantity: 1, currentQuantity: 1 }, { variantId: 'V2', quantity: 1, currentQuantity: 1 }];
    });

    it('the Chess seat is raised when no place is recorded on the order', async () => {
        seatTaken(null);
        await reconcileForwardProgram(order);
        expect(raisePaymentException).toHaveBeenCalledWith('UNCLAIMED_SEATS', expect.objectContaining({ programId: 8 }));
    });

    it('the Chess seat is raised when the Robotics place is recorded on the order', async () => {
        seatTaken({ programId: 7 });
        await reconcileForwardProgram(order);
        expect(raisePaymentException).toHaveBeenCalledWith('UNCLAIMED_SEATS', expect.objectContaining({ programId: 8 }));
    });

    it('says someone already holds a place on the order, not that it was bought outside the app, and enrolls nobody', async () => {
        seatTaken({ programId: 7 });
        expect(await reconcileForwardProgram(order)).toBe(true);
        expect(raisePaymentException).toHaveBeenCalledTimes(1);
        const { reason } = (raisePaymentException as jest.Mock).mock.calls[0][1];
        expect(reason).toContain('Someone already holds a place this order paid for. The order also paid for 1 place in Chess');
        expect(reason).not.toContain('straight from the store');
        expect(activateProgramEnrollment).not.toHaveBeenCalled();
    });

    it('the Chess seat is not raised once the order is refunded', async () => {
        seatTaken({ programId: 7 });
        expect(await reconcileForwardProgram({ ...order, financialStatus: 'REFUNDED', totalRefundedCents: 10000 })).toBe(true);
        expect(raisePaymentException).not.toHaveBeenCalled();
    });

    it('the Chess seat is not raised again when another problem on the order already covers it', async () => {
        seatTaken({ programId: 7 });
        (prisma.paymentException.findMany as jest.Mock).mockResolvedValue([{ kind: 'UNMATCHED_ORDER', programId: 8, personId: 41 }]);
        expect(await reconcileForwardProgram(order)).toBe(true);
        expect(raisePaymentException).not.toHaveBeenCalled();
    });

    it('rewords the problem the order already has, so it names only the seats still left', async () => {
        seatTaken({ programId: 7 });
        (prisma.paymentException.findMany as jest.Mock).mockResolvedValue([{ kind: 'UNCLAIMED_SEATS', programId: 7, personId: null }]);
        await reconcileForwardProgram(order);
        expect(raisePaymentException).toHaveBeenCalledTimes(1);
        const { reason } = (raisePaymentException as jest.Mock).mock.calls[0][1];
        expect(reason).toContain('1 place in Chess');
        expect(reason).not.toContain('Robotics');
    });

    describe('when the order already has a problem, raised for Robotics', () => {
        const { recordPaymentException } = jest.requireActual<typeof import('../reconcile/exceptions')>('../reconcile/exceptions');
        const stored = { id: 5, kind: 'UNCLAIMED_SEATS', programId: 7, personId: null, severity: 'WARN', evidence: null, reason: '1 place in Robotics' };

        /** Reads the order again with that problem stored, and writes what the raise decides. */
        async function readAgain(status: string) {
            seatTaken({ programId: 7 });
            (prisma.paymentException.findMany as jest.Mock).mockResolvedValue([stored]);
            (prisma.paymentException.findFirst as jest.Mock).mockResolvedValue({ ...stored, status });
            await reconcileForwardProgram(order);
            const [kind, ref] = jest.mocked(raisePaymentException).mock.calls[0];
            return recordPaymentException(prisma, kind, ref);
        }

        it('an open one moves to Chess with its new wording, and owes no email', async () => {
            expect(await readAgain('OPEN')).toBeNull();
            expect(prisma.paymentException.update).toHaveBeenCalledTimes(1);
            expect(prisma.paymentException.update).toHaveBeenCalledWith({
                where: { id: 5 },
                data: { evidence: null, reason: expect.stringContaining('1 place in Chess'), programId: 8 },
            });
            expect(prisma.paymentException.create).not.toHaveBeenCalled();
        });

        it('a resolved one is left as it is', async () => {
            expect(await readAgain('RESOLVED')).toBeNull();
            expect(prisma.paymentException.update).not.toHaveBeenCalled();
            expect(prisma.paymentException.updateMany).not.toHaveBeenCalled();
            expect(prisma.paymentException.create).not.toHaveBeenCalled();
        });
    });

    it.each([
        ['offers a hand match when no checkout made the order', null, true],
        ["offers a refund and no hand match when the app's checkout made the order", [{ key: 'Program_ID', value: '7' }], false],
    ])('%s', async (_label, noteAttributes, handMatch) => {
        seatTaken({ programId: 7 });
        await reconcileForwardProgram({ ...order, noteAttributes });
        const { reason } = (raisePaymentException as jest.Mock).mock.calls[0][1];
        expect(reason).toMatch(/1 place in Chess .*refund that part of the order in the store/i);
        expect(reason.includes('then match this order to it by hand')).toBe(handMatch);
    });
});

describe('an order for two Robotics seats, matched by hand to one person', () => {
    beforeEach(() => {
        mockLines.now = [{ variantId: 'V1', quantity: 2, currentQuantity: 2 }];
        seatTaken({ programId: 7 });
    });

    it('the seat left over on a paid order is raised', async () => {
        await reconcileForwardProgram(order);
        expect(raisePaymentException).toHaveBeenCalledWith('UNCLAIMED_SEATS', expect.objectContaining({ programId: 7 }));
    });

    it('names every program with seats left in the one problem, raised for the one with no place on the order', async () => {
        mockLines.now = [...mockLines.now, { variantId: 'V2', quantity: 1, currentQuantity: 1 }];
        await reconcileForwardProgram(order);
        expect(raisePaymentException).toHaveBeenCalledTimes(1);
        expect(raisePaymentException).toHaveBeenCalledWith('UNCLAIMED_SEATS', expect.objectContaining({
            programId: 8,
            reason: expect.stringContaining('1 place in Robotics and 1 place in Chess'),
        }));
    });

    it('a refunded order has no seat left to place', async () => {
        await reconcileForwardProgram({ ...order, financialStatus: 'REFUNDED', totalRefundedCents: 10000 });
        expect(raisePaymentException).not.toHaveBeenCalledWith('UNCLAIMED_SEATS', expect.anything());
    });
});
