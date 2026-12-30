/**
 * @jest-environment node
 *
 * A household lead's resubmit, answer and hide: what each hands the service, and how a refusal reads.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { answerInfoRequest, hideTrustedAdult, resubmitWithChanges, TrustedAdultError } from '@/lib/trusted-adult/service';
import { POST as HIDE } from '../hide/route';
import { POST as RESUBMIT } from '../resubmit/route';

jest.mock('next-auth/next', () => ({ getServerSession: jest.fn() }));
jest.mock('@/lib/auth-options', () => ({ authOptions: {} }));
jest.mock('@/lib/trusted-adult/service', () => ({
    ...jest.requireActual('@/lib/trusted-adult/service'),
    answerInfoRequest: jest.fn(),
    hideTrustedAdult: jest.fn(),
    resubmitWithChanges: jest.fn(),
}));
const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');

const LEAD = 3;
const facts = {
    trustedAdultName: 'Grandma',
    trustedAdultPhone: '555-123-4567',
    trustedAdultEmail: 'grandma@example.com',
    familyContext: 'May collect the kids on weekdays.',
};
const post = (action: 'hide' | 'resubmit', id: string, body: object = {}) =>
    new NextRequest(`http://localhost/api/trusted-adults/${id}/${action}`, { method: 'POST', body: JSON.stringify(body) });

beforeEach(() => {
    jest.clearAllMocks();
    (getServerSession as jest.Mock).mockResolvedValue({ user: { id: LEAD, householdId: 10 } });
    (answerInfoRequest as jest.Mock).mockResolvedValue({ id: 21 });
    (resubmitWithChanges as jest.Mock).mockResolvedValue({ id: 22 });
});

describe('POST /api/trusted-adults/[id]/resubmit', () => {
    it('opens a new review with the changed facts', async () => {
        const res = await RESUBMIT(post('resubmit', '7', facts));

        expect(await res.json()).toEqual({ reviewId: 22 });
        expect(resubmitWithChanges).toHaveBeenCalledWith(7, LEAD, facts);
        expect(answerInfoRequest).not.toHaveBeenCalled();
    });

    it.each([
        ['the reply', 'Mondays only.', 'Mondays only.'],
        ['no reply when it is not text', { text: 'x' }, null],
    ])("answers the Board's question with the facts and %s", async (_what, reply, passed) => {
        const res = await RESUBMIT(post('resubmit', '7', { ...facts, answer: true, reply }));

        expect(await res.json()).toEqual({ reviewId: 21 });
        expect(answerInfoRequest).toHaveBeenCalledWith(7, LEAD, { ...facts, reply: passed });
        expect(resubmitWithChanges).not.toHaveBeenCalled();
    });

    it('passes on the refusal of someone who does not lead the household', async () => {
        (resubmitWithChanges as jest.Mock).mockRejectedValue(new TrustedAdultError('forbidden', 'You must be a lead of this household.'));

        const res = await RESUBMIT(post('resubmit', '7', facts));

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'You must be a lead of this household.', code: 'forbidden' });
    });
});

describe('POST /api/trusted-adults/[id]/hide', () => {
    it('hides the trusted adult as the signed-in person', async () => {
        const res = await HIDE(post('hide', '7'));

        expect(res.status).toBe(200);
        expect(hideTrustedAdult).toHaveBeenCalledWith(7, LEAD);
    });

    it('passes on the refusal of someone who does not lead the household', async () => {
        jest.mocked(hideTrustedAdult).mockRejectedValueOnce(new TrustedAdultError('forbidden', 'You must be a lead of this household.'));

        const res = await HIDE(post('hide', '7'));

        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'You must be a lead of this household.', code: 'forbidden' });
    });
});

it.each([
    ['resubmit', RESUBMIT],
    ['hide', HIDE],
] as const)('%s refuses an id that is not a number', async (action, handler) => {
    const res = await handler(post(action, 'abc', facts));

    expect(res.status).toBe(400);
    expect(resubmitWithChanges).not.toHaveBeenCalled();
    expect(hideTrustedAdult).not.toHaveBeenCalled();
});
