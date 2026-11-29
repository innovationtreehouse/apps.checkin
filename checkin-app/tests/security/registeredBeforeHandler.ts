/** Registered verbs whose route file still serves them outside handler(); the integration sweeps do not drive them. */
export const REGISTERED_BEFORE_HANDLER: ReadonlySet<string> = new Set([
    'GET /api/membership-audit/compliance',
    'GET /api/membership-ops/households',
    'GET /api/membership-ops/participants/merge/analyze',
    'PATCH /api/roles',
]);
