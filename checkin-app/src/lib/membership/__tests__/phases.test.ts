import { stepperActiveIndex } from '@/lib/membership/phases';

describe('stepperActiveIndex', () => {
    it('holds a paid application owed a refund past payment, where a paid clearance wait sits', () => {
        expect(stepperActiveIndex('PENDING_REFUND')).toBe(stepperActiveIndex('PENDING_BG_CLEARANCE'));
        expect(stepperActiveIndex('PENDING_REFUND')).toBe(3);
    });
});
