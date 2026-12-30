<!-- GENERATED — do not edit by hand.
     Source: the machine module’s exported TRANSITIONS, via src/lib/lifecycle/machineSpecs.ts.
     Regenerate: npm run generate:lifecycle-artifacts
     Drift-checked by src/lib/lifecycle/__tests__/artifactsDrift.test.ts. -->

# ProgramParticipant enrollment — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    ACTIVE --> WITHDRAWN: withdraw
    ACTIVE --> [*]: remove
    PENDING_DENIED --> ACTIVE: activateUnheld
    PENDING_DENIED --> ACTIVE: enrollByHandUnheld
    PENDING_DENIED --> WITHDRAWN: withdraw
    PENDING_DENIED --> [*]: remove
    PENDING_HELD --> ACTIVE: activateHeld
    PENDING_HELD --> ACTIVE: approveHeld
    PENDING_HELD --> ACTIVE: enrollByHandHeld
    PENDING_HELD --> PENDING_HELD_DENIED: denyHeld
    PENDING_HELD --> WITHDRAWN: withdraw
    PENDING_HELD --> [*]: remove
    PENDING_HELD_DENIED --> ACTIVE: activateHeld
    PENDING_HELD_DENIED --> ACTIVE: enrollByHandHeld
    PENDING_HELD_DENIED --> WITHDRAWN: withdraw
    PENDING_HELD_DENIED --> [*]: remove
    PENDING_HOLD_FAILED --> ACTIVE: activateUnheld
    PENDING_HOLD_FAILED --> ACTIVE: approveUnheld
    PENDING_HOLD_FAILED --> ACTIVE: enrollByHandUnheld
    PENDING_HOLD_FAILED --> PENDING_DENIED: denyUnheld
    PENDING_HOLD_FAILED --> PENDING_HELD: apply
    PENDING_HOLD_FAILED --> PENDING_HELD: manualHold
    PENDING_HOLD_FAILED --> WITHDRAWN: withdraw
    PENDING_HOLD_FAILED --> [*]: remove
    PENDING_UNPAID --> ACTIVE: activateUnheld
    PENDING_UNPAID --> ACTIVE: enrollByHandUnheld
    PENDING_UNPAID --> PENDING_HELD: apply
    PENDING_UNPAID --> PENDING_HOLD_FAILED: holdFailed
    PENDING_UNPAID --> WITHDRAWN: withdraw
    PENDING_UNPAID --> [*]: remove
    RESERVED --> ACTIVE: confirmComp
    RESERVED --> PENDING_UNPAID: confirmPaid
    RESERVED --> [*]: dropReservation
    WITHDRAWN --> ACTIVE: reenrollComp
    WITHDRAWN --> PENDING_UNPAID: reenrollPaid
    [*] --> ACTIVE: enrollComp
    [*] --> PENDING_UNPAID: enrollPaid
    [*] --> RESERVED: reserve
    ACTIVE --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | activateHeld | activateUnheld | apply | approveHeld | approveUnheld | confirmComp | confirmPaid | denyHeld | denyUnheld | dropReservation | enrollByHandHeld | enrollByHandUnheld | enrollComp | enrollPaid | holdFailed | manualHold | reenrollComp | reenrollPaid | remove | reserve | withdraw |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ∅ | — | — | — | — | — | — | — | — | — | — | — | — | ACTIVE | PENDING_UNPAID | — | — | — | — | — | RESERVED | — |
| PENDING_UNPAID | — | ACTIVE | PENDING_HELD | — | — | — | — | — | — | — | — | ACTIVE | — | — | PENDING_HOLD_FAILED | — | — | — | ∅ | — | WITHDRAWN |
| PENDING_HOLD_FAILED | — | ACTIVE | PENDING_HELD | — | ACTIVE | — | — | — | PENDING_DENIED | — | — | ACTIVE | — | — | — | PENDING_HELD | — | — | ∅ | — | WITHDRAWN |
| PENDING_DENIED | — | ACTIVE | — | — | — | — | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | ∅ | — | WITHDRAWN |
| PENDING_HELD | ACTIVE | — | — | ACTIVE | — | — | — | PENDING_HELD_DENIED | — | — | ACTIVE | — | — | — | — | — | — | — | ∅ | — | WITHDRAWN |
| PENDING_HELD_DENIED | ACTIVE | — | — | — | — | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | ∅ | — | WITHDRAWN |
| ACTIVE | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | ∅ | — | WITHDRAWN |
| WITHDRAWN | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | ACTIVE | PENDING_UNPAID | — | — | — |
| RESERVED | — | — | — | — | — | ACTIVE | PENDING_UNPAID | — | — | ∅ | — | — | — | — | — | — | — | — | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (9):** ACTIVE, PENDING_DENIED, PENDING_HELD, PENDING_HELD_DENIED, PENDING_HOLD_FAILED, PENDING_UNPAID, RESERVED, WITHDRAWN, ∅
- **Terminal (no outbound edge):** (none)
- **Accepting (designated resting states):** ACTIVE
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
