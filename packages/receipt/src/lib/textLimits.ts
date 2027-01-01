// How long a receipt's typed text may be, for the schemas that check it and the boxes it is typed in.

export const MAX_RETAILER = 500;
export const MAX_LINE_DESCRIPTION = 500;
/** The longest part number or manufacturer a line holds. */
export const MAX_LINE_LABEL = 100;

/** What to show on a box whose text, as it is sent and measured, is over `max`; undefined while it fits. */
export const textError = (sent: string, max: number) => (sent.length > max ? `Enter at most ${max} characters` : undefined);
