import { Alert } from "@mantine/core";

export const FAILED_STEP_NOTE =
  "These steps failed. Each one goes to the Problems list in System Status, where a sysadmin will retry, fix or dismiss it.";

/** Tells an inventory manager, who has no Retry, where a failed step went. */
export function FailedStepNote({ note = FAILED_STEP_NOTE }: { note?: string }) {
  return <Alert color="yellow" mb="md">{note}</Alert>;
}
