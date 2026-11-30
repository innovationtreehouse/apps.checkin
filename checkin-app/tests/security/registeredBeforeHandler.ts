/** Registered verbs whose route file still serves them outside handler(); the integration sweeps do not drive them. */
export const REGISTERED_BEFORE_HANDLER: ReadonlySet<string> = new Set([
    'GET /api/household/emergency-contacts',
    'GET /api/household/visits',
    'GET /api/people/search',
    'GET /api/profile/onboarding-status',
    'GET /api/my-programs/conflicts',
    'GET /api/programs/mine',
    'GET /api/events/mine',
    'GET /api/notifications',
    'GET /api/outreach/status',
    'GET /api/membership-audit/compliance',
]);
