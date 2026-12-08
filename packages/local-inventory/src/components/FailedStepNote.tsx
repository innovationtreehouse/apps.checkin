import { Alert } from "@mantine/core";

export const FAILED_STEP_NOTE =
  "These steps failed. Each one is on the Problems list in System Status, where a sysadmin will retry or fix it.";

/** Tells an inventory manager, who has no Retry, where a failed step went. */
export function FailedStepNote() {
  return <Alert color="yellow" mb="md">{FAILED_STEP_NOTE}</Alert>;
}
