/**
 * @jest-environment node
 */
import { EmergencyContactError } from '@/lib/emergencyContacts/service';
import { intakeErrorResponse } from '@/lib/membership/intakeResponse';

describe('intakeErrorResponse', () => {
    it('answers a refused emergency contact as a 400 against that field, so the form can point to it', async () => {
        const res = intakeErrorResponse(new EmergencyContactError('is_member', 'Choose someone outside the household.'), 'save intake');
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Choose someone outside the household.', code: 'is_member', fields: ['emergencyContact'] });
    });
});
