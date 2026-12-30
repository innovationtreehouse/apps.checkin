import { NextResponse } from "next/server";
import type { ExternalError } from "@/lib/membership/external";
import { EXTERNAL_ERROR_STATUS } from "@/lib/membership/externalErrorStatus";
import type { PaymentError } from "@/lib/membership/payment";
import { PAYMENT_ERROR_STATUS } from "@/lib/membership/paymentErrorStatus";
import type { RenewalError } from "@/lib/membership/renewal";
import { RENEWAL_ERROR_STATUS } from "@/lib/membership/renewalErrorStatus";
import type { ReviewError } from "@/lib/membership/review";
import { REVIEW_ERROR_STATUS } from "@/lib/membership/reviewErrorStatus";
import type { TrustedAdultError } from "@/lib/trusted-adult/service";
import { TRUSTED_ADULT_ERROR_STATUS } from "@/lib/trusted-adult/trustedAdultErrorStatus";

function codedResponse<C extends string>(error: { message: string; code: C }, statusFor: Record<C, number>) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: statusFor[error.code] });
}

export const reviewErrorResponse = (error: ReviewError) => codedResponse(error, REVIEW_ERROR_STATUS);
export const paymentErrorResponse = (error: PaymentError) => codedResponse(error, PAYMENT_ERROR_STATUS);
export const externalErrorResponse = (error: ExternalError) => codedResponse(error, EXTERNAL_ERROR_STATUS);
export const renewalErrorResponse = (error: RenewalError) => codedResponse(error, RENEWAL_ERROR_STATUS);
export const trustedAdultErrorResponse = (error: TrustedAdultError) => codedResponse(error, TRUSTED_ADULT_ERROR_STATUS);
