import { applicationsIncompleteWhere } from '@/lib/nav/todoCounts';

describe('applicationsIncompleteWhere', () => {
    it('leaves out a paid application owed a refund: the awaiting-refund count holds it', () => {
        for (const reviewsChecks of [true, false]) {
            expect(applicationsIncompleteWhere(reviewsChecks).AND).toContainEqual({
                status: { notIn: ['INTAKE', 'PENDING_RENEWAL', 'BLOCKED', 'PENDING_REFUND'] },
            });
        }
    });
});
