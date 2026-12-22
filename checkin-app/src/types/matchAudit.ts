/** POST /api/finance-ops/s-read/match-audit/track */
export type TrackBody =
    | { kind: "order"; shopifyOrderId: string }
    | { kind: "membership"; processId: number }
    | { kind: "enrollment"; programId: number; personId: number };
