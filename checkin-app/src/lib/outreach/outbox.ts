/** The outbox key of an outreach item's message: one per item, so the message is written and sent once. */
export const outreachOutboxKey = (itemId: number): string => `outreach-item-${itemId}`;
