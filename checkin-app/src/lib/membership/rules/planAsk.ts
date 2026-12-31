import type { ScholarshipRequestKind } from "@/generated/prisma/client";
import type { ProcessStatus } from "@/lib/membership/lifecycle";

/** The application a household asks for a payment plan on. */
type Asking = { status: ProcessStatus; isPaymentPlanRequested: boolean; scholarshipRequestKind: ScholarshipRequestKind | null };

type PlanAsk =
    | { act: "refuse"; message: string }
    | { act: "nothing" }
    | { act: "correct"; kind: ScholarshipRequestKind }
    | { act: "open"; requestKind: ScholarshipRequestKind | null };

/**
 * What a household's payment-plan request does to its application. A repeat with a new
 * kind corrects the kind; any other repeat changes nothing. `kind` is null when the
 * household named none, and a first request then takes the application's stored kind.
 */
export function judgePlanAsk(process: Asking, kind: ScholarshipRequestKind | null): PlanAsk {
    if (process.status !== "PENDING_PAYMENT") return { act: "refuse", message: "This application is not awaiting payment" };
    if (!process.isPaymentPlanRequested) return { act: "open", requestKind: kind ?? process.scholarshipRequestKind };
    if (!kind || kind === process.scholarshipRequestKind) return { act: "nothing" };
    return { act: "correct", kind };
}
