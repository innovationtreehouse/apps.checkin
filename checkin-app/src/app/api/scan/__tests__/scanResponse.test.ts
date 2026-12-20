import type { Person, Visit } from '@/generated/prisma/client';
import { toResponse, type ScanResult } from '../scanResponse';

const person = { id: 1, name: 'Ada Lovelace', nickname: null, email: 'ada@example.com' } as Person;
const visit = {
    id: 9,
    personId: 1,
    arrivedAt: new Date('2026-12-01T10:00:00Z'),
    departedAt: new Date('2026-12-01T12:00:00Z'),
    facilityCloseId: 4,
    forceCloseToken: 'stored-token',
    forceCloseWarnedAt: new Date('2026-12-01T11:59:00Z'),
    forceCloseActorId: 2,
} as Visit;

const results: [string, ScanResult][] = [
    ['a check-in', { kind: 'checkin', person, visit, supervisionShort: false, departedAtClose: false }],
    ['a check-in departed at a close', { kind: 'checkin', person, visit, supervisionShort: false, departedAtClose: true }],
    ['a checkout', { kind: 'checkout', person, visit, closed: false }],
];

describe('toResponse', () => {
    it.each(results)('%s carries only the picked visit fields', async (_label, result) => {
        const body = await (await toResponse(result, { signedRequest: true })).json();

        expect(JSON.stringify(body)).not.toContain('stored-token');
        expect(body.visit).toEqual({
            id: 9,
            arrivedAt: '2026-12-01T10:00:00.000Z',
            departedAt: '2026-12-01T12:00:00.000Z',
            departedAtClose: true,
        });
    });

    it('says a visit no close ended was not departed at a close', async () => {
        const open = { ...visit, departedAt: null, facilityCloseId: null } as Visit;
        const body = await (await toResponse({ kind: 'checkin', person, visit: open, supervisionShort: false, departedAtClose: false }, { signedRequest: true })).json();

        expect(body.visit).toEqual({ id: 9, arrivedAt: '2026-12-01T10:00:00.000Z', departedAt: null, departedAtClose: false });
    });

    it('sends a null visit when a checkout departed no row', async () => {
        const body = await (await toResponse({ kind: 'checkout', person, visit: null, closed: false }, { signedRequest: true })).json();

        expect(body.visit).toBeNull();
    });
});
