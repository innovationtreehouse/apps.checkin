/**
 * @jest-environment node
 *
 * Each opaque 500 the two wrappers answer writes one ErrorLog row, keyed by method and
 * path with no query string, and a failed write leaves the response as it was.
 */
import type { NextRequest as NextRequestType } from 'next/server';
import type { AuthResult } from '@/types/auth';
import { defineFileRoute, defineRoute } from '@/security/core';
import { handler, notFound } from '@/security/handler';
import { fileHandler, type FileHandlerFn, type FileResult } from '@/security/fileHandler';
import { authenticateRequest } from '@/lib/auth';
import { logBackendError } from '@/lib/logger';
import { recordFinanceViewCall } from '@/lib/finance/financeViewLog';

jest.mock('@/lib/auth', () => ({ authenticateRequest: jest.fn() }));
jest.mock('@/lib/logger', () => ({ logBackendError: jest.fn() }));
jest.mock('@/lib/finance/financeViewLog', () => ({
    ...jest.requireActual('@/lib/finance/financeViewLog'),
    recordFinanceViewCall: jest.fn(),
}));
// jest.setup.js stubs next/server down to NextResponse.json; the request class is the real one.
const { NextRequest } = jest.requireActual<{ NextRequest: typeof NextRequestType }>('next/server');
const mockAuth = jest.mocked(authenticateRequest);
const mockLog = jest.mocked(logBackendError);
const mockRecord = jest.mocked(recordFinanceViewCall);

const JSON_ENDPOINT = 'GET /api/__test__/sel/receipts/[id]';
const KIOSK_ENDPOINT = 'GET /api/__test__/sel/kiosk-receipts/[id]';
const FILE_ENDPOINT = 'GET /api/__test__/sel/receipts/[id]/file';
const ROUTE = 'GET /api/__test__/sel/receipts/r1';

defineRoute({
    endpoint: JSON_ENDPOINT,
    authorize: 'authenticated',
    envelope: null,
    returns: ['ReceiptView'],
    orderedView: [['isBoardMember', ['everyones:internal', 'public']]],
    financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] },
});
defineRoute({
    endpoint: KIOSK_ENDPOINT,
    authorize: 'kiosk',
    envelope: null,
    returns: ['ReceiptView'],
    orderedView: [['kiosk', ['everyones:internal', 'public']]],
    financeView: { records: [{ key: 'ReceiptView', id: 'id', model: 'Receipt' }] },
});
defineFileRoute({
    endpoint: FILE_ENDPOINT,
    authorize: 'authenticated',
    orderedView: [['isBoardMember', ['everyones:pii', 'everyones:personal', 'everyones:internal', 'public']]],
    file: { model: 'Receipt', field: 'fileBlob' },
});

const request = () => new NextRequest('http://localhost/api/__test__/sel/receipts/r1?q=Jane%20Donor');
const ctx = { params: Promise.resolve({ id: 'r1' }) };

const getFile = (fn: FileHandlerFn, endpoint = FILE_ENDPOINT) => fileHandler(endpoint, fn)(request(), ctx);
const getJson = (endpoint = JSON_ENDPOINT) =>
    handler(endpoint, async () => ({ ReceiptView: [{ id: 'r1', uploadedByUserId: 4, receiptTotalCents: 98765 }] }))(request(), ctx);

const someoneElsesFile = (over: Partial<FileResult> = {}): FileResult => ({
    row: { id: 'r1', uploadedByUserId: 4, fileBlob: new Uint8Array([0x68, 0x69]) },
    contentType: 'text/plain',
    ...over,
});

async function expectOpaque500(res: Response) {
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal Server Error' });
}

function expectOneRow(err: Error) {
    expect(mockLog.mock.calls).toEqual([[err, ROUTE]]);
}

beforeEach(() => {
    mockLog.mockReset();
    mockRecord.mockReset();
    mockAuth.mockReset();
    mockAuth.mockResolvedValue({
        type: 'session',
        user: { id: 1, householdId: 50, isSysadmin: false, isBoardMember: true, isKeyholder: false, isBackgroundCheckReviewer: false, isOperations: false },
    } as AuthResult);
    jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('fileHandler', () => {
    it('records a file function that throws', async () => {
        const boom = new Error('file store refused the read');
        await expectOpaque500(await getFile(async () => { throw boom; }));
        expectOneRow(boom);
    });

    it.each<[string, Partial<FileResult>]>([
        ['no bytes', { row: { id: 'r1', uploadedByUserId: 4, fileBlob: 'secret text' } }],
        ['a disallowed content type', { contentType: 'text/html' as FileResult['contentType'] }],
    ])('records a file function that returns %s, without the row', async (_, over) => {
        await expectOpaque500(await getFile(async () => someoneElsesFile(over)));
        expectOneRow(new Error('File handler returned no bytes or a disallowed content type'));
    });

    it('records nothing for a thrown ApiResponseError', async () => {
        expect((await getFile(async () => { throw notFound(); })).status).toBe(404);
        expect(mockLog).not.toHaveBeenCalled();
    });

    it('still answers the opaque 500 when recording the error throws', async () => {
        mockLog.mockRejectedValue(new Error('error log unavailable'));
        await expectOpaque500(await getFile(async () => { throw new Error('boom'); }));
    });
});

describe.each([
    ['handler', () => getJson()],
    ['fileHandler', () => getFile(async () => someoneElsesFile())],
] as [string, () => Promise<Response>][])('a finance view that cannot be saved, through %s', (_, get) => {
    it('is recorded once and refuses the response', async () => {
        const down = new Error('db down');
        mockRecord.mockRejectedValue(down);
        await expectOpaque500(await get());
        expectOneRow(down);
    });

    it('still refuses the response when recording the error throws', async () => {
        mockRecord.mockRejectedValue(new Error('db down'));
        mockLog.mockRejectedValue(new Error('error log unavailable'));
        await expectOpaque500(await get());
    });

    it('records no error once the view is saved', async () => {
        expect((await get()).status).toBe(200);
        expect(mockRecord).toHaveBeenCalledTimes(1);
        expect(mockLog).not.toHaveBeenCalled();
    });
});

it('records a finance view with no person to name', async () => {
    mockAuth.mockResolvedValue({ type: 'kiosk' } as AuthResult);
    await expectOpaque500(await getJson(KIOSK_ENDPOINT));
    expectOneRow(new Error('Finance view has no person to record'));
});

it.each([
    ['handler', (endpoint: string) => getJson(endpoint), 'No registry entry for'],
    ['fileHandler', (endpoint: string) => getFile(async () => someoneElsesFile(), endpoint), 'No file-route registry entry for'],
] as [string, (endpoint: string) => Promise<Response>, string][])('records a %s route with no registry entry', async (_, get, message) => {
    const endpoint = 'GET /api/__test__/sel/unregistered';
    await expectOpaque500(await get(endpoint));
    expectOneRow(new Error(`${message} ${endpoint}`));
});
