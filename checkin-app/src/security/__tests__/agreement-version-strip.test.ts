/**
 * @jest-environment node
 */
/**
 * Boundary coverage for the agreement-version synthetic views. The adopted
 * versions reach sysadmin and board, adoption reaches the Board alone, and the
 * needs-to-re-sign list reaches sysadmin and board; a public view keeps only
 * the public names, and nothing a model does not declare survives the stripper.
 */
import { stripBag } from '@/security/stripper';
import type { CallerContext } from '@/security/access-resolvers';
import { getRoute, type Token } from '@/security/core';
import { classifications, relations } from '@/security/agreementVersionSyntheticClassifications';
import { SCOPE_BINDINGS } from '@/security/scopeBindings';
import '@/security/registry';

const LIST = 'GET /api/settings/membership/agreement-versions';
const ADOPT = 'POST /api/settings/membership/agreement-versions';
const RESIGN = 'GET /api/membership-audit/agreement-resign';

const ctx: CallerContext = {
    selfId: 1,
    householdId: 10,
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

const BOARD_VIEW: readonly Token[] = ['everyones:internal', 'public'];

const version = {
    document: 'MEMBERSHIP',
    version: 8,
    s3Key: 'agreements/membership/8.pdf',
    sha256: 'a'.repeat(64),
    byteSize: 120_000,
    pageCount: 6,
    minimumVersion: 8,
    resignTiming: 'NOW',
    note: 'Material change to section 4',
    adoptedAt: '2026-12-01T00:00:00.000Z',
};
const adoption = { adopted: true, previousMinimumVersion: 7, requestsCancelled: 3, agreementsOpened: 40, version };
const resignRow = {
    kind: 'PERSON_AGREEMENT',
    householdId: 10,
    householdName: 'Alvarez',
    personId: 1,
    personName: 'Ana Alvarez',
    signedVersion: 7,
    minimumVersion: 8,
    requestOpen: true,
    processId: 42,
};

function tokensFor(endpoint: string, role: string): readonly Token[] {
    const entry = getRoute(endpoint)?.orderedView.find(([r]) => r === role);
    if (!entry) throw new Error(`${endpoint} has no view for ${role}`);
    return entry[1];
}

const stripOne = (model: string, value: object, tokens: readonly Token[]) =>
    stripBag({ [model]: value }, tokens, ctx)[model];

describe('agreement version synthetic views', () => {
    it('tiers every field internal except the public identity of a re-sign row', () => {
        const PUBLIC = new Set(['kind', 'householdId', 'householdName', 'personId', 'personName']);
        for (const [model, fields] of Object.entries(classifications)) {
            for (const [field, tier] of Object.entries(fields)) {
                const expected = model === 'AgreementResignRow' && PUBLIC.has(field) ? 'public' : 'internal';
                expect(`${model}.${field}:${tier}`).toBe(`${model}.${field}:${expected}`);
            }
        }
        expect(relations).toEqual({
            AgreementVersionAdoption: { version: { model: 'AgreementVersion', isList: false } },
            AgreementMinimumRaise: { change: { model: 'AgreementMinimumChangeRow', isList: false } },
        });
    });

    it('binds their_households on the re-sign row for coverage only', () => {
        expect(SCOPE_BINDINGS.AgreementResignRow).toEqual({
            their_households: { field: 'householdId', eqCtx: 'householdId' },
        });
        const grants = getRoute(RESIGN)?.orderedView.flatMap(([, tokens]) => tokens) ?? [];
        expect(grants.filter((t) => !t.startsWith('everyones:') && t !== 'public')).toEqual([]);
    });

    it.each(['isSysadmin', 'isBoardMember'])('the adopted versions reach %s whole', (role) => {
        expect(stripOne('AgreementVersion', [version], tokensFor(LIST, role))).toEqual([version]);
    });

    it('an adoption reaches the Board whole, with an undeclared key dropped', () => {
        const leaky = { ...adoption, adoptedById: 5, version: { ...version, adoptedById: 5 } };
        expect(stripOne('AgreementVersionAdoption', leaky, tokensFor(ADOPT, 'isBoardMember'))).toEqual(adoption);
    });

    it.each(['isSysadmin', 'isBoardMember'])('a re-sign row reaches %s whole, with an undeclared key dropped', (role) => {
        const leaky = { ...resignRow, email: 'ana@example.com', dateOfBirth: '2000-01-01' };
        expect(stripOne('AgreementResignRow', [leaky], tokensFor(RESIGN, role))).toEqual([resignRow]);
    });

    it('a public view keeps only the names of a re-sign row and nothing of a version', () => {
        expect(stripOne('AgreementVersion', version, ['public'])).toEqual({});
        expect(stripOne('AgreementResignRow', resignRow, ['public'])).toEqual({
            kind: 'PERSON_AGREEMENT',
            householdId: 10,
            householdName: 'Alvarez',
            personId: 1,
            personName: 'Ana Alvarez',
        });
    });

    it('registers the version list for sysadmin and board', () => {
        const route = getRoute(LIST);
        expect(route?.authorize).toEqual({ anyRole: ['isSysadmin', 'isBoardMember'] });
        expect(route?.envelope).toBe('versions');
        expect(route?.returns).toEqual(['AgreementVersion']);
        expect(route?.orderedView).toEqual([
            ['isSysadmin', BOARD_VIEW],
            ['isBoardMember', BOARD_VIEW],
        ]);
    });

    it('registers adoption for the Board alone', () => {
        const route = getRoute(ADOPT);
        expect(route?.authorize).toEqual({ anyRole: ['isBoardMember'] });
        expect(route?.envelope).toBeNull();
        expect(route?.returns).toEqual(['AgreementVersionAdoption', 'AgreementVersion']);
        expect(route?.orderedView).toEqual([['isBoardMember', BOARD_VIEW]]);
    });

    it('registers the needs-to-re-sign list for sysadmin and board as rows', () => {
        const route = getRoute(RESIGN);
        expect(route?.authorize).toEqual({ anyRole: ['isSysadmin', 'isBoardMember'] });
        expect(route?.envelope).toBe('rows');
        expect(route?.returns).toEqual(['AgreementResignRow']);
        expect(route?.orderedView).toEqual([
            ['isSysadmin', BOARD_VIEW],
            ['isBoardMember', BOARD_VIEW],
        ]);
    });
});
