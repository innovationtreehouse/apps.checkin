<!-- GENERATED — do not edit by hand.
     Source: packages/bulk-donation/src/workflows/disbursement.artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/bulk-donation
     Drift-checked by packages/bulk-donation/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Disbursement (DisbursementSnapshot.state) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    state OWNER_ASSIGNED_accountsUnresolved <<choice>>
    state HOLD_RESUBMITTED_accountsUnresolved <<choice>>
    HOLD_RESUBMITTED_accountsUnresolved --> completed: [else] complete
    HOLD_RESUBMITTED_accountsUnresolved --> on_hold: [accountsUnresolved] hold
    OWNER_ASSIGNED_accountsUnresolved --> completed: [else] complete
    OWNER_ASSIGNED_accountsUnresolved --> on_hold: [accountsUnresolved] hold
    [*] --> awaiting_ownership: create
    awaiting_ownership --> OWNER_ASSIGNED_accountsUnresolved: OWNER_ASSIGNED
    on_hold --> HOLD_RESUBMITTED_accountsUnresolved: HOLD_RESUBMITTED
    completed --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | create | OWNER_ASSIGNED | HOLD_RESUBMITTED |
| --- | --- | --- | --- |
| ∅ | awaiting_ownership | — | — |
| awaiting_ownership | — | completed, on_hold | — |
| on_hold | — | — | completed, on_hold |
| completed | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (4):** awaiting_ownership, completed, on_hold, ∅
- **Terminal (no outbound edge):** completed
- **Accepting (designated resting states):** completed
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
