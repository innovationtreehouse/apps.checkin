// How long a typed reason may be once trimmed, for the schemas that check it and the boxes it is typed in.

/** Finance's reason for rejecting a receipt. */
export const MAX_REJECT_REASON = 2000;
/** The reason for ignoring a file, discarding mail or resetting a reading allowance. */
export const MAX_REASON = 500;

/** What to show on a reason box whose trimmed text is over `max`; undefined while it fits. */
export const reasonError = (reason: string, max: number) => (reason.trim().length > max ? `Enter at most ${max} characters` : undefined);
