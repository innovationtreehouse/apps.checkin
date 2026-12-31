<!-- GENERATED — do not edit by hand.
     Source: packages/local-inventory/src/workflows/artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/local-inventory
     Drift-checked by packages/local-inventory/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Merge conflict (InventoryMergeConflict.status) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    [*] --> pending: create
    pending --> resolved: resolve
    resolved --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | create | resolve |
| --- | --- | --- |
| ∅ | pending | — |
| pending | — | resolved |
| resolved | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (3):** pending, resolved, ∅
- **Terminal (no outbound edge):** resolved
- **Accepting (designated resting states):** resolved
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
