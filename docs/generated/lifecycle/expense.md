<!-- GENERATED — do not edit by hand.
     Source: packages/expense/src/workflows/expense.artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/expense
     Drift-checked by packages/expense/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Expense (Expense.stage) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    state FLOW_STARTED_allOwnersResolved <<choice>>
    state ALL_APPROVALS_TERMINAL_anyRejected <<choice>>
    state ALL_APPROVALS_TERMINAL_hasCapital <<choice>>
    state CAPITAL_REVIEW_SUBMITTED_hasCapitalItems <<choice>>
    ALL_APPROVALS_TERMINAL_anyRejected --> ALL_APPROVALS_TERMINAL_hasCapital: [else]
    ALL_APPROVALS_TERMINAL_anyRejected --> rejected: [anyRejected] rejectByOwners
    ALL_APPROVALS_TERMINAL_hasCapital --> capital_review: [hasCapital] openCapitalReview
    ALL_APPROVALS_TERMINAL_hasCapital --> qb_pending: [else] approveToQb
    CAPITAL_REVIEW_SUBMITTED_hasCapitalItems --> qb_pending: [else] clearCapitalReview
    CAPITAL_REVIEW_SUBMITTED_hasCapitalItems --> set_depreciation_cycle: [hasCapitalItems] designateCapital
    FLOW_STARTED_allOwnersResolved --> assign_ownership: [else] startAssignOwnership
    FLOW_STARTED_allOwnersResolved --> owner_approval: [allOwnersResolved] startOwnerApproval
    [*] --> pending: create
    assign_ownership --> owner_approval: ownersAssigned
    assign_ownership --> qb_complete: skipBeforeBoard
    capital_review --> CAPITAL_REVIEW_SUBMITTED_hasCapitalItems: CAPITAL_REVIEW_SUBMITTED
    capital_review --> qb_complete: skipBeforeBoard
    owner_approval --> ALL_APPROVALS_TERMINAL_anyRejected: ALL_APPROVALS_TERMINAL
    owner_approval --> qb_complete: skipBeforeBoard
    pending --> FLOW_STARTED_allOwnersResolved: FLOW_STARTED
    qb_error --> owner_approval: reopenApproval
    qb_error --> qb_complete: settleByFinance
    qb_error --> qb_pending: resubmit
    qb_on_hold --> owner_approval: reopenApproval
    qb_on_hold --> qb_complete: skipBeforeBoard
    qb_on_hold --> qb_error: qbError
    qb_on_hold --> qb_pending: holdsResolved
    qb_pending --> owner_approval: reopenApproval
    qb_pending --> qb_complete: qbComplete
    qb_pending --> qb_complete: skipBeforeBoard
    qb_pending --> qb_error: qbError
    qb_pending --> qb_on_hold: holdsCreated
    qb_pending --> qb_skipped: qbSkipped
    set_depreciation_cycle --> qb_complete: skipBeforeBoard
    set_depreciation_cycle --> qb_pending: setDepreciation
    qb_complete --> [*]
    qb_skipped --> [*]
    rejected --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | create | holdsCreated | holdsResolved | ownersAssigned | qbComplete | qbError | qbSkipped | reopenApproval | resubmit | setDepreciation | settleByFinance | skipBeforeBoard | FLOW_STARTED | ALL_APPROVALS_TERMINAL | CAPITAL_REVIEW_SUBMITTED |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ∅ | pending | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| pending | — | — | — | — | — | — | — | — | — | — | — | — | assign_ownership, owner_approval | — | — |
| assign_ownership | — | — | — | owner_approval | — | — | — | — | — | — | — | qb_complete | — | — | — |
| owner_approval | — | — | — | — | — | — | — | — | — | — | — | qb_complete | — | capital_review, qb_pending, rejected | — |
| capital_review | — | — | — | — | — | — | — | — | — | — | — | qb_complete | — | — | qb_pending, set_depreciation_cycle |
| set_depreciation_cycle | — | — | — | — | — | — | — | — | — | qb_pending | — | qb_complete | — | — | — |
| qb_pending | — | qb_on_hold | — | — | qb_complete | qb_error | qb_skipped | owner_approval | — | — | — | qb_complete | — | — | — |
| qb_on_hold | — | — | qb_pending | — | — | qb_error | — | owner_approval | — | — | — | qb_complete | — | — | — |
| qb_error | — | — | — | — | — | — | — | owner_approval | qb_pending | — | qb_complete | — | — | — | — |
| qb_complete | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| qb_skipped | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| rejected | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (12):** assign_ownership, capital_review, owner_approval, pending, qb_complete, qb_error, qb_on_hold, qb_pending, qb_skipped, rejected, set_depreciation_cycle, ∅
- **Terminal (no outbound edge):** qb_complete, qb_skipped, rejected
- **Accepting (designated resting states):** qb_complete, qb_skipped, rejected
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
