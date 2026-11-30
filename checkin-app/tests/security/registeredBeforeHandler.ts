/** Registered verbs whose route file still serves them outside handler(); the integration sweeps do not drive them. */
export const REGISTERED_BEFORE_HANDLER: ReadonlySet<string> = new Set([
    'GET /api/facility/trends',
    'GET /api/safety/emergency-contacts',
    'GET /api/membership-audit/households-missing-contact',
    'GET /api/membership-audit/unclaimed-households',
    'GET /api/membership/renewal-status',
    'GET /api/my-programs/conflicts',
    'GET /api/programs/mine',
    'GET /api/events/mine',
    'GET /api/notifications',
    'GET /api/outreach/status',
    'GET /api/membership-audit/compliance',
    'GET /api/membership-ops/households',
    'GET /api/membership-ops/participants/merge/analyze',
    'GET /api/membership/payment',
    'POST /api/membership/request-payment-plan',
]);
