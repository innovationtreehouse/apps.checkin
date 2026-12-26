<!-- GENERATED — do not edit by hand.
     Source: packages/global-catalog/src/workflows/artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/global-catalog
     Drift-checked by packages/global-catalog/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Catalog conflict resolution (ReferenceConflict.resolvedAt and resolution) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    [*] --> open: report
    open --> keep_existing: keepExisting
    open --> use_proposed: useProposed
    keep_existing --> [*]
    use_proposed --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | keepExisting | report | useProposed |
| --- | --- | --- | --- |
| ∅ | — | open | — |
| open | keep_existing | — | use_proposed |
| keep_existing | — | — | — |
| use_proposed | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (4):** keep_existing, open, use_proposed, ∅
- **Terminal (no outbound edge):** keep_existing, use_proposed
- **Accepting (designated resting states):** keep_existing, use_proposed
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
