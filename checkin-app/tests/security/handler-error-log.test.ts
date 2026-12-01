/**
 * @jest-environment node
 */
/**
 * An unexpected throw in a handler fn writes one ErrorLog row, keyed by method
 * and path as withAuth keys it, and still answers the opaque 500. Known
 * refusals (401, 403, a thrown ApiResponseError) write none.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import { getServerSession } from 'next-auth/next';
import { logBackendError } from '@/lib/logger';
import { badRequest, handler, type ModelBag } from '@/security/handler';

jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn(), logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockSession = getServerSession as jest.MockedFunction<typeof getServerSession>;
const mockLog = logBackendError as jest.MockedFunction<typeof logBackendError>;

const GET = 'GET /api/roles';

function signIn(isSysadmin: boolean) {
    mockSession.mockResolvedValue({
        user: {
            id: 5,
            isSysadmin,
            isBoardMember: false,
            isKeyholder: false,
            isBackgroundCheckReviewer: false,
            isOperations: false,
            isInventoryManager: false,
            isFinance: false,
        },
        expires: '2099-01-01',
    });
}

async function call(impl: () => Promise<ModelBag>) {
    const req = new NextRequest('http://localhost/api/roles', { method: 'GET' });
    return handler(GET, impl)(req, { params: Promise.resolve({}) });
}

beforeEach(() => {
    mockSession.mockReset();
    mockLog.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => jest.restoreAllMocks());

describe('handler error log', () => {
    it('records an unexpected throw once and answers the opaque 500', async () => {
        signIn(true);
        const boom = new Error('db connection lost: secret detail');

        const res = await call(async () => { throw boom; });

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
        expect(mockLog).toHaveBeenCalledTimes(1);
        expect(mockLog).toHaveBeenCalledWith(boom, 'GET /api/roles');
    });

    it('still answers the opaque 500 when recording the error throws', async () => {
        signIn(true);
        mockLog.mockRejectedValue(new Error('error log unavailable'));

        const res = await call(async () => { throw new Error('boom'); });

        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Internal Server Error' });
    });

    it('records nothing for a thrown ApiResponseError', async () => {
        signIn(true);

        const res = await call(async () => { throw badRequest('Missing name'); });

        expect(res.status).toBe(400);
        expect(mockLog).not.toHaveBeenCalled();
    });

    it('records nothing for an unauthenticated caller', async () => {
        mockSession.mockResolvedValue(null);
        const impl = jest.fn(async () => ({}));

        const res = await call(impl);

        expect(res.status).toBe(401);
        expect(impl).not.toHaveBeenCalled();
        expect(mockLog).not.toHaveBeenCalled();
    });

    it('records nothing for a caller outside the gate', async () => {
        signIn(false);
        const impl = jest.fn(async () => ({}));

        const res = await call(impl);

        expect(res.status).toBe(403);
        expect(impl).not.toHaveBeenCalled();
        expect(mockLog).not.toHaveBeenCalled();
    });
});
