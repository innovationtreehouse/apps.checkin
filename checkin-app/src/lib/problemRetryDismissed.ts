import { ServiceError } from "@checkin/component-kit";

/** Retry dismissed the item unsent because it is no longer owed; `reason` is a fixed phrase with no personal data. */
export class RetryDismissed extends ServiceError {
    constructor(readonly reason: string) {
        super(409, `${reason}; the email is dismissed, not sent`);
    }
}
