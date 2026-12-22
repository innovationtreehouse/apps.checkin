<!-- GENERATED — do not edit by hand.
     Source: packages/global-catalog/src/workflows/artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/global-catalog
     Drift-checked by packages/global-catalog/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Catalog conversion challenge (ConversionChallenge.status) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    [*] --> pending: create
    pending --> accepted: accept
    pending --> rejected: reject
    accepted --> [*]
    rejected --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | accept | create | reject |
| --- | --- | --- | --- |
| ∅ | — | pending | — |
| pending | accepted | — | rejected |
| accepted | — | — | — |
| rejected | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (4):** accepted, pending, rejected, ∅
- **Terminal (no outbound edge):** accepted, rejected
- **Accepting (designated resting states):** accepted, rejected
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
