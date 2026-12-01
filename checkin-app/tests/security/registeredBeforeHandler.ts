/** Registered verbs whose route file still serves them outside handler(); the integration sweeps do not drive them. */
export const REGISTERED_BEFORE_HANDLER: ReadonlySet<string> = new Set([
    'GET /api/household/emergency-contacts',
    'GET /api/people/search',
    'GET /api/profile/onboarding-status',
    'GET /api/notifications',
    'GET /api/membership-audit/compliance',
]);
