/** A gift's owner was decided, or gifts arrived. `allReady`: no gift of the disbursement still needs an owner. */
export type OwnerAssignedEvent = { type: 'OWNER_ASSIGNED'; allReady: boolean };

/** Finance resubmitted a held disbursement, or released its fees-only hold. */
export type HoldResubmittedEvent = { type: 'HOLD_RESUBMITTED' };

/** What starts a workflow cycle. */
export type DisbursementEvent = OwnerAssignedEvent | HoldResubmittedEvent;
