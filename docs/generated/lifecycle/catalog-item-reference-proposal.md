<!-- GENERATED — do not edit by hand.
     Source: packages/global-catalog/src/workflows/artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/global-catalog
     Drift-checked by packages/global-catalog/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Catalog item-reference proposal (ItemReferenceProposal.status) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    [*] --> pending: create
    pending --> approved: approve
    pending --> rejected: reject
    pending --> superseded: supersede
    approved --> [*]
    rejected --> [*]
    superseded --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | approve | create | reject | supersede |
| --- | --- | --- | --- | --- |
| ∅ | — | pending | — | — |
| pending | approved | — | rejected | superseded |
| approved | — | — | — | — |
| rejected | — | — | — | — |
| superseded | — | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (5):** approved, pending, rejected, superseded, ∅
- **Terminal (no outbound edge):** approved, rejected, superseded
- **Accepting (designated resting states):** approved, rejected, superseded
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
