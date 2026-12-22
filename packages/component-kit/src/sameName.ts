/** What a save adding a new person answers when someone on file has the name. Client-safe: this file imports nothing. */
export const SAME_NAME_CODE = "SAME_NAME_ACKNOWLEDGEMENT_REQUIRED";

/**
 * The words for a new reimbursee whose name is on file. `canPick` when a match can be picked,
 * `ageMissing` when one can't until their age is recorded, and `household` is why one in the
 * viewer's own household can't.
 */
export function sameNameMessage(name: string, { canPick, ageMissing, household }: { canPick: boolean; ageMissing: boolean; household?: string }): string {
  return [
    `Someone on file is already named ${name}.`,
    canPick && "Pick them if they are the person to reimburse.",
    household,
    ageMissing && "A person with this name can't be picked until their age is recorded.",
    "Add a new person only if this is someone else.",
  ].filter(Boolean).join(" ");
}
