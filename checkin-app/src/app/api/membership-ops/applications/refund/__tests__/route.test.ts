/**
 * @jest-environment node
 *
 * The Board's "Record refund" route: who may call it, what a call must carry, and how
 * the service's refusals reach the page. The real handler() runs, so the registry
 * decides who is admitted and which fields are answered.
 */
import { getServerSession } from 'next-auth/next';
import { recordRefund } from '@/lib/membership/refund';
import { ReviewError } from '@/lib/membership/review';
import { POST } from '../route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/membership/refund', () => ({ recordRefund: jest.fn() }));

const post = (body: string) => POST(new Request('http://localhost:4000/api/membership-ops/applications/refund', { method: 'POST', body }) as unknown as Parameters<typeof POST>[0]);
const refund = (body: unknown) => post(JSON.stringify(body));

function signedIn(roles: { isBoardMember?: boolean; isSysadmin?: boolean }) {
    jest.mocked(getServerSession).mockResolvedValue({ user: { id: 3, isBoardMember: false, isSysadmin: false, ...roles } });
}

beforeEach(() => {
    jest.mocked(recordRefund).mockReset().mockResolvedValue({ status: 'PENDING_PAYMENT' });
    signedIn({ isBoardMember: true });
});

describe('POST /api/membership-ops/applications/refund', () => {
    it("records the refund as the caller, with the trimmed reason, and answers the application's new step", async () => {
        const res = await refund({ processId: 7, reason: '  Family moved away ' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ process: { id: 7, status: 'PENDING_PAYMENT' } });
        expect(recordRefund).toHaveBeenCalledWith(7, 3, 'Family moved away');
    });

    it('refuses a sysadmin who is not on the Board, and a signed-out caller', async () => {
        signedIn({ isSysadmin: true });
        expect((await refund({ processId: 7, reason: 'Refunded' })).status).toBe(403);
        jest.mocked(getServerSession).mockResolvedValue(null);
        expect((await refund({ processId: 7, reason: 'Refunded' })).status).toBe(401);
        expect(recordRefund).not.toHaveBeenCalled();
    });

    it.each([
        ['no application', { reason: 'Refunded' }],
        ['no reason', { processId: 7 }],
        ['a blank reason', { processId: 7, reason: '   ' }],
    ])('refuses a request with %s, recording nothing', async (_label, body) => {
        expect((await refund(body)).status).toBe(400);
        expect(recordRefund).not.toHaveBeenCalled();
    });

    it('refuses a body that is not JSON', async () => {
        expect((await post('{')).status).toBe(400);
        expect(recordRefund).not.toHaveBeenCalled();
    });

    it.each([
        ['not_found', 404],
        ['same_household_applicant', 403],
        ['wrong_phase', 409],
    ] as const)('answers the %s refusal with %i and its reason', async (code, status) => {
        jest.mocked(recordRefund).mockRejectedValue(new ReviewError(code, 'Why it was refused.'));
        const res = await refund({ processId: 7, reason: 'Refunded' });
        expect(res.status).toBe(status);
        expect(await res.json()).toEqual({ error: 'Why it was refused.' });
    });
});
