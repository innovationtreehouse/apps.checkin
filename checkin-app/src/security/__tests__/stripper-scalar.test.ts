/**
 * @jest-environment node
 *
 * A scalar or a non-plain object in a model position (a bag value or a relation)
 * carries no field name to classify, so the stripper drops it rather than passing
 * it through. A non-plain object throws under tests instead.
 */
import { stripBag, stripValue } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import type { Token } from '@/security/core';

function ctx(): CallerContext {
    return {
        selfId: undefined,
        householdId: undefined,
        isKeyholder: false,
        isKiosk: false,
        programsLed: new Set(),
        programsCoreVolIn: new Set(),
        participantIdsInScopePrograms: new Set(),
        householdIdsInScopePrograms: new Set(),
        eventIdsInScopePrograms: new Set(),
        activeVisitorIds: new Set(),
        ledHouseholdMemberIds: new Set(),
    };
}

const NONE: readonly Token[] = [];
const ALL = ['public', 'member', 'everyones:pii', 'everyones:personal', 'everyones:internal'] as Token[];

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

describe('stripper — scalars in a model position', () => {
    it.each(['jane@example.org', 42, true])('drops a bare %p bag value', (scalar) => {
        expect(stripBag({ Person: scalar }, NONE, ctx())).toEqual({ Person: null });
    });

    it('drops scalars inside a model array', () => {
        expect(stripValue('Person', ['jane@example.org', 7], NONE, ctx())).toEqual([null, null]);
    });

    it('drops a scalar where a relation row belongs, whatever the tokens', () => {
        const out = stripValue('Visit', { id: 1, person: 'jane@example.org' }, ALL, ctx()) as Record<string, unknown>;
        expect(out.person).toBeNull();
    });

    it('still passes null and undefined through', () => {
        expect(stripValue('Person', null, NONE, ctx())).toBeNull();
        expect(stripValue('Person', undefined, NONE, ctx())).toBeUndefined();
    });
});

describe('stripper — non-plain objects in a model position', () => {
    const workerId = process.env.JEST_WORKER_ID;
    afterEach(() => {
        process.env.JEST_WORKER_ID = workerId;
    });
    const outsideJest = () => {
        delete process.env.JEST_WORKER_ID;
    };

    it.each([
        ['a Date', new Date('2026-01-01T00:00:00Z')],
        ['a Buffer', Buffer.from('jane@example.org')],
        ['a Map', new Map([['email', 'jane@example.org']])],
    ])('drops %s with a warning outside tests', (_label, value) => {
        outsideJest();
        expect(stripBag({ Person: value }, ALL, ctx())).toEqual({ Person: null });
        expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("non-row object under model 'Person'"));
    });

    it('drops a Date where a relation row belongs, outside tests', () => {
        outsideJest();
        const out = stripValue('Visit', { id: 1, person: new Date() }, ALL, ctx()) as Record<string, unknown>;
        expect(out.person).toBeNull();
    });

    it('throws on a Date under tests', () => {
        expect(process.env.JEST_WORKER_ID).toBeDefined();
        expect(() => stripValue('Person', new Date(), ALL, ctx())).toThrow(/non-row object under model 'Person'/);
    });

    it('still strips a plain row, and a null-prototype one', () => {
        const row: Record<string, unknown> = Object.assign(Object.create(null), { id: 1 });
        expect(stripValue('Person', { id: 1 }, ALL, ctx())).toEqual(stripValue('Person', row, ALL, ctx()));
    });
});
