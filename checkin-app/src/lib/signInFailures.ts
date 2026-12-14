/**
 * The app's QuickBooks and receipt-mailbox sign-ins whose token refresher failed, as Problems alerts. Each check of a
 * sign-in (System Status, and the nightly run before the daily email) records its outcome here, so the Problems list
 * reads this table and never calls a refresher itself.
 */
import { kindOf, ServiceError, type StuckItem } from "@checkin/component-kit";
import { message } from "@/lib/configHealth";
import { logger } from "@/lib/logger";
import prisma from "@/lib/prisma";

/** The name the Problems list gives these items. */
export const SIGN_IN_LIBRARY = "sign-in";

const SIGN_INS = {
    quickbooks: {
        failed: "QuickBooks sign-in can't be refreshed, so nothing is posted to QuickBooks",
        fix: "Finance reconnects it by re-running the QuickBooks consent.",
    },
    "receipt-mailbox": {
        failed: "Receipts mailbox sign-in can't be refreshed, so mailed receipts are not read",
        fix: "Ops reconnects it by re-running the Gmail consent.",
    },
} as const;

export type SignIn = keyof typeof SIGN_INS;

const isSignIn = (name: string): name is SignIn => Object.hasOwn(SIGN_INS, name);

/** Keeps a failed refresh: the time the failures began, and the latest one's message unless the login was revoked. Never throws. */
export async function recordSignInFailure(signIn: SignIn, err: unknown): Promise<void> {
    const reason = kindOf(err) === "connection" ? null : message(err);
    try {
        await prisma.signInFailure.upsert({ where: { signIn }, create: { signIn, reason }, update: { reason } });
    } catch (dbErr) {
        logger.error(`[sign-in] could not record the failed ${signIn} sign-in refresh:`, dbErr);
    }
}

/** Clears a sign-in's failure once it refreshes, or once it is no longer in use. Never throws. */
export async function clearSignInFailure(signIn: SignIn): Promise<void> {
    try {
        await prisma.signInFailure.deleteMany({ where: { signIn } });
    } catch (err) {
        logger.error(`[sign-in] could not clear the ${signIn} sign-in failure:`, err);
    }
}

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Each failing sign-in as an alert raised when its failures began, saying what stopped and how to reconnect it. */
export async function signInFailureItems(): Promise<(StuckItem & { detail: string; alert: true })[]> {
    const rows = await prisma.signInFailure.findMany({ orderBy: { failingSince: "asc" } });
    return rows.flatMap((r) => {
        if (!isSignIn(r.signIn)) return [];
        const { failed, fix } = SIGN_INS[r.signIn];
        const cause = r.reason ? sentence(r.reason) : "Its login was revoked.";
        return [{
            id: r.signIn,
            step: "sign-in refresh",
            href: "/system-status/health",
            failedAt: r.failingSince,
            alert: true as const,
            detail: `${failed}. ${cause} ${fix} System Status shows the refresher's latest answer`,
        }];
    });
}

export async function retrySignIn(): Promise<void> {
    throw new ServiceError(409, "A sign-in has nothing to retry: reconnect it, and the line clears when System Status next refreshes it");
}
