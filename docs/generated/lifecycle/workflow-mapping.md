<!-- GENERATED — do not edit by hand.
     Source: packages/workflow-mapping/src/workflows/received-receipt.artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/workflow-mapping
     Drift-checked by packages/workflow-mapping/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Workflow mapping (ReceivedReceipt.state) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    [*] --> applying: create
    [*] --> pending_review: create
    apply_failed --> applying: retry
    apply_failed --> closed_by_hand: closeOut
    applying --> apply_failed: pushFailed
    applying --> resolved: pushSucceeded
    pending_review --> applying: proceed
    closed_by_hand --> [*]
    resolved --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | closeOut | create | proceed | pushFailed | pushSucceeded | retry |
| --- | --- | --- | --- | --- | --- | --- |
| ∅ | — | applying, pending_review | — | — | — | — |
| pending_review | — | — | applying | — | — | — |
| applying | — | — | — | apply_failed | resolved | — |
| apply_failed | closed_by_hand | — | — | — | — | applying |
| resolved | — | — | — | — | — | — |
| closed_by_hand | — | — | — | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (6):** apply_failed, applying, closed_by_hand, pending_review, resolved, ∅
- **Terminal (no outbound edge):** closed_by_hand, resolved
- **Accepting (designated resting states):** closed_by_hand, resolved
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
