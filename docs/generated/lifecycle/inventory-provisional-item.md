<!-- GENERATED — do not edit by hand.
     Source: packages/local-inventory/src/workflows/artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/local-inventory
     Drift-checked by packages/local-inventory/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Provisional item (InventoryProvisionalItem.status) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    [*] --> pending: create
    pending --> approved: approve
    pending --> mapped_to_existing: mapToExisting
    pending --> rejected: reject
    approved --> [*]
    mapped_to_existing --> [*]
    rejected --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | approve | create | mapToExisting | reject |
| --- | --- | --- | --- | --- |
| ∅ | — | pending | — | — |
| pending | approved | — | mapped_to_existing | rejected |
| approved | — | — | — | — |
| rejected | — | — | — | — |
| mapped_to_existing | — | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (5):** approved, mapped_to_existing, pending, rejected, ∅
- **Terminal (no outbound edge):** approved, mapped_to_existing, rejected
- **Accepting (designated resting states):** approved, mapped_to_existing, rejected
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
