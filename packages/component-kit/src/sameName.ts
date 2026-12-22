/** What a save adding a new person answers when someone on file has the name. Client-safe: this file imports nothing. */
export const SAME_NAME_CODE = "SAME_NAME_ACKNOWLEDGEMENT_REQUIRED";

export function sameNameMessage(name: string): string {
  return `Someone on file is already named ${name}. Pick them, or add a new person anyway.`;
}
