import { stepEntry, type StepTable } from "@/lib/problemsSteps";

/**
 * Who may retry each library step: "board" is the Board alone, "sysadmin" a sysadmin or the Board. The Board
 * alone retries steps that post to QuickBooks and replays a captured email, both finance's work.
 */
const RETRY_ROLE: StepTable<"board" | "sysadmin"> = {
    receipt: {
        flow: "sysadmin",
        "push to mapping": "sysadmin",
        "donor sync": "sysadmin",
        "mail message": "board",
        "outcome email": "sysadmin",
        "mail history expired": "sysadmin",
        "mail backlog growing": "sysadmin",
    },
    "workflow mapping": { apply: "sysadmin", "catalog event": "sysadmin" },
    expense: {
        intake: "sysadmin",
        "catalog event": "sysadmin",
        "QuickBooks processing": "board",
        "QuickBooks posting": "board",
        "outcome email": "sysadmin",
    },
    gifts: { "QuickBooks posting": "board", "capital asset registration": "sysadmin", "donor letter": "sysadmin" },
    income: { "QuickBooks posting": "board", "QuickBooks posting over cap": "board" },
    "local inventory": { "inventory delta": "sysadmin", "catalog event": "sysadmin", "provisional item": "sysadmin" },
};

/** Whether this viewer may retry this Problems list item: the Board any step, a sysadmin any step RETRY_ROLE does not keep for the Board. */
export function mayRetry(viewer: { isSysadmin?: boolean; isBoardMember?: boolean } | null | undefined, item: { library: string; step: string }): boolean {
    if (viewer?.isBoardMember === true) return true;
    return viewer?.isSysadmin === true && stepEntry(RETRY_ROLE, item) !== "board";
}
