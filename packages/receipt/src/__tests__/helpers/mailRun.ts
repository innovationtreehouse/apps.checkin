import { startMailRun, type MailIntakeResult } from "../../services/mailIntake";

/** Starts a mail run and waits until its drain ends and the lease is released, as finance's catch-up does. */
export async function runMail(): Promise<MailIntakeResult> {
  const run = await startMailRun();
  return run.status === "started" ? run.done : run;
}
