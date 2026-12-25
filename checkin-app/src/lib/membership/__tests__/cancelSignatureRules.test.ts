import { cancelSignatureRefusal, stepWithoutSignature, type SignedAgreement } from '../rules/cancelSignature';
import { ALL_STATUSES, SIGNATURE_CANCEL_RETURNS, isLegalTransition } from '../lifecycle';

const recorded: SignedAgreement = {
    kind: 'INITIAL',
    status: 'PENDING_PAYMENT',
    contractSignedAt: new Date('2026-12-01'),
    paidAt: null,
    signatureSource: 'BOARD_RECORDED',
};

describe('cancelSignatureRefusal', () => {
    it.each(['INTAKE', 'PENDING_EXTERNAL_ACTION', 'PENDING_PAYMENT', 'BLOCKED'] as const)('allows an unpaid Board-recorded signature at %s', (status) => {
        expect(cancelSignatureRefusal({ ...recorded, status }, 'NONE')).toBeNull();
    });

    it('allows a renewal of a member household', () => {
        expect(cancelSignatureRefusal({ ...recorded, kind: 'RENEWAL' }, 'ACTIVE')).toBeNull();
    });

    it.each<[string, Partial<SignedAgreement>, RegExp]>([
        ['a paid application', { paidAt: new Date(), status: 'PENDING_BG_CLEARANCE' }, /already paid/],
        ['a completed application', { status: 'ACTIVE' }, /already paid/],
        ['a re-sign by a member household', { kind: 'MEMBERSHIP_RESIGN', status: 'ACTIVE' }, /already paid/],
        ["one adult's own agreement", { kind: 'PERSON_AGREEMENT', status: 'ACTIVE' }, /Only a household's/],
        ['a Key Volunteer agreement', { kind: 'KEY_VOLUNTEER_AGREEMENT', status: 'ACTIVE' }, /Only a household's/],
        ['a closed application', { status: 'ARCHIVED' }, /closed/],
        ['an unsigned agreement', { contractSignedAt: null }, /isn't signed/],
        ['an e-signature', { signatureSource: 'ZOHO' }, /recorded by hand/],
        ['a signature with no recorded source', { signatureSource: null }, /recorded by hand/],
    ])('refuses %s', (_label, change, message) => {
        expect(cancelSignatureRefusal({ ...recorded, ...change }, 'NONE')).toMatch(message);
    });

    it('refuses a denied household', () => {
        expect(cancelSignatureRefusal(recorded, 'DENIED')).toMatch(/denied/);
    });
});

describe('stepWithoutSignature', () => {
    it('returns the steps past the agreement to it, along declared edges, and leaves the rest', () => {
        for (const status of ALL_STATUSES) {
            const moves = (SIGNATURE_CANCEL_RETURNS as readonly string[]).includes(status);
            expect(stepWithoutSignature(status)).toBe(moves ? 'PENDING_EXTERNAL_ACTION' : status);
            if (moves) expect(isLegalTransition(status, 'PENDING_EXTERNAL_ACTION')).toBe(true);
        }
    });
});
