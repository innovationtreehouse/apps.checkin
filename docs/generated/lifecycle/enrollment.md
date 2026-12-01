<!-- GENERATED — do not edit by hand.
     Source: the machine module’s exported TRANSITIONS, via src/lib/lifecycle/machineSpecs.ts.
     Regenerate: npm run generate:lifecycle-artifacts
     Drift-checked by src/lib/lifecycle/__tests__/artifactsDrift.test.ts. -->

# ProgramParticipant enrollment — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    ACTIVE --> WITHDRAWN: T12 withdraw
    ACTIVE --> [*]: T11 remove(comp/approved)
    PENDING_HELD --> ACTIVE: T16 enroll-by-hand(held)
    PENDING_HELD --> ACTIVE: T4 activate(held)
    PENDING_HELD --> ACTIVE: T5 approve
    PENDING_HELD --> PENDING_HELD_DENIED: T6 deny
    PENDING_HELD --> WITHDRAWN: T13 withdraw(held)
    PENDING_HELD --> [*]: T9 remove
    PENDING_HELD_DENIED --> ACTIVE: T16 enroll-by-hand(denied)
    PENDING_HELD_DENIED --> ACTIVE: T4 activate(denied)
    PENDING_HELD_DENIED --> WITHDRAWN: T13 withdraw(denied)
    PENDING_HELD_DENIED --> [*]: T9 remove(denied)
    PENDING_HOLD_FAILED --> ACTIVE: T16 enroll-by-hand(hold failed)
    PENDING_HOLD_FAILED --> ACTIVE: T4 activate(hold failed)
    PENDING_HOLD_FAILED --> ACTIVE: T5 approve(no hold)
    PENDING_HOLD_FAILED --> PENDING_HELD: T3 apply(retry)
    PENDING_HOLD_FAILED --> PENDING_HELD: T3m manual-hold
    PENDING_HOLD_FAILED --> PENDING_UNPAID: T6f deny(no hold)
    PENDING_HOLD_FAILED --> WITHDRAWN: T13 withdraw(hold failed)
    PENDING_HOLD_FAILED --> [*]: T9 remove(hold failed)
    PENDING_UNPAID --> ACTIVE: T16 enroll-by-hand(unpaid)
    PENDING_UNPAID --> ACTIVE: T4 activate(payment)
    PENDING_UNPAID --> PENDING_HELD: T3 apply(−1 ok)
    PENDING_UNPAID --> PENDING_HOLD_FAILED: T3f apply(−1 FAILS)
    PENDING_UNPAID --> WITHDRAWN: T13 withdraw(unpaid)
    PENDING_UNPAID --> [*]: T7 remove(unpaid)
    RESERVED --> ACTIVE: T19 confirm(comp)
    RESERVED --> PENDING_UNPAID: T19 confirm(paid)
    RESERVED --> [*]: T18 decline
    RESERVED --> [*]: T18 release
    RESERVED --> [*]: T18 unreserve
    WITHDRAWN --> ACTIVE: T15 re-enroll(comp)
    WITHDRAWN --> PENDING_UNPAID: T14 re-enroll(paid)
    [*] --> ACTIVE: T2 enroll(comp)
    [*] --> PENDING_UNPAID: T1 enroll(paid)
    [*] --> RESERVED: T17 reserve
    ACTIVE --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | T1 enroll(paid) | T11 remove(comp/approved) | T12 withdraw | T13 withdraw(denied) | T13 withdraw(held) | T13 withdraw(hold failed) | T13 withdraw(unpaid) | T14 re-enroll(paid) | T15 re-enroll(comp) | T16 enroll-by-hand(denied) | T16 enroll-by-hand(held) | T16 enroll-by-hand(hold failed) | T16 enroll-by-hand(unpaid) | T17 reserve | T18 decline | T18 release | T18 unreserve | T19 confirm(comp) | T19 confirm(paid) | T2 enroll(comp) | T3 apply(retry) | T3 apply(−1 ok) | T3f apply(−1 FAILS) | T3m manual-hold | T4 activate(denied) | T4 activate(held) | T4 activate(hold failed) | T4 activate(payment) | T5 approve | T5 approve(no hold) | T6 deny | T6f deny(no hold) | T7 remove(unpaid) | T9 remove | T9 remove(denied) | T9 remove(hold failed) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| UNENROLLED | PENDING_UNPAID | — | — | — | — | — | — | — | — | — | — | — | — | RESERVED | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| PENDING_UNPAID | — | — | — | — | — | — | WITHDRAWN | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | — | PENDING_HELD | PENDING_HOLD_FAILED | — | — | — | — | ACTIVE | — | — | — | — | UNENROLLED | — | — | — |
| PENDING_HOLD_FAILED | — | — | — | — | — | WITHDRAWN | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | — | PENDING_HELD | — | — | PENDING_HELD | — | — | ACTIVE | — | — | ACTIVE | — | PENDING_UNPAID | — | — | — | UNENROLLED |
| PENDING_HELD | — | — | — | — | WITHDRAWN | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | — | — | — | — | — | — | — | ACTIVE | — | — | ACTIVE | — | PENDING_HELD_DENIED | — | — | UNENROLLED | — | — |
| PENDING_HELD_DENIED | — | — | — | WITHDRAWN | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | — | — | — | — | — | — | — | ACTIVE | — | — | — | — | — | — | — | — | — | UNENROLLED | — |
| ACTIVE | — | UNENROLLED | WITHDRAWN | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| WITHDRAWN | — | — | — | — | — | — | — | PENDING_UNPAID | ACTIVE | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| RESERVED | — | — | — | — | — | — | — | — | — | — | — | — | — | — | UNENROLLED | UNENROLLED | UNENROLLED | ACTIVE | PENDING_UNPAID | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |

## Reachability

- **Initial:** UNENROLLED
- **Reachable (8):** ACTIVE, PENDING_HELD, PENDING_HELD_DENIED, PENDING_HOLD_FAILED, PENDING_UNPAID, RESERVED, UNENROLLED, WITHDRAWN
- **Terminal (no outbound edge):** (none)
- **Accepting (designated resting states):** ACTIVE
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
