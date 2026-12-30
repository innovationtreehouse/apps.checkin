import type { PaymentError } from "@/lib/membership/payment";

export const PAYMENT_ERROR_STATUS: Record<PaymentError["code"], number> = {
    not_found: 404,
    wrong_phase: 409,
    forbidden: 403,
};
