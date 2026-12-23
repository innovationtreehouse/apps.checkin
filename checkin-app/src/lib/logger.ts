import prisma from "./prisma";

export const logger = {
    info: (...args: unknown[]) => console.info(...args),
    warn: (...args: unknown[]) => console.warn(...args),
    error: (...args: unknown[]) => console.error(...args),
};

/**
 * Logs a backend error to the database and automatically purges logs older than 30 days.
 * 
 * @param error Error object or string
 * @param route The API route or function name where the error occurred
 * @param context Optional additional context to help with debugging
 */
export async function logBackendError(error: unknown, route?: string, context?: unknown) {
    try {
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error ? error.stack : undefined;

        // 1. Insert the new error log
        await prisma.errorLog.create({
            data: {
                message,
                route,
                stack,
                context: context ? JSON.parse(JSON.stringify(context)) : undefined, // Ensure it's JSON serializable
            }
        });

        // 2. Enforce 30-day TTL: Delete logs older than 30 days
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);

        await prisma.errorLog.deleteMany({
            where: {
                timestamp: {
                    lt: thirtyDaysAgo
                }
            }
        });
    } catch (loggingError) {
        // Fallback to console if the database logging itself fails
        console.error("Failed to log backend error to database:", loggingError);
        console.error("Original error:", error);
    }
}

/** The Link Status sources a failed email is logged under. */
export const EMAIL_FAILURE_SOURCES = ["email", "post-event-email"] as const;

/**
 * The Link Status rows past their retention: older than 90 days, except a failed email no
 * person has marked resolved, which stays until someone deals with it.
 */
export function expiredIntegrationErrors(now = new Date()) {
    const ninetyDaysAgo = new Date(now);
    ninetyDaysAgo.setUTCDate(ninetyDaysAgo.getUTCDate() - 90);
    return {
        timestamp: { lt: ninetyDaysAgo },
        NOT: { source: { in: [...EMAIL_FAILURE_SOURCES] }, resolvedAt: null },
    };
}

/** Deletes the expired Link Status rows. Runs nightly and after each new row. */
export async function purgeOldIntegrationErrors(now = new Date()): Promise<void> {
    await prisma.integrationErrorLog.deleteMany({ where: expiredIntegrationErrors(now) });
}

/**
 * Persists an external-integration / link failure (Shopify, etc.) for the
 * System Status > Link Status tab, then purges old rows (purgeOldIntegrationErrors).
 *
 * @param source Short integration label, e.g. "shopify" or "shopify-webhook"
 * @param error  Error object or string
 * @param context Optional extra context (program name, ids, etc.)
 */
export async function logIntegrationError(source: string, error: unknown, context?: unknown) {
    try {
        const message = error instanceof Error ? error.message : String(error);

        await prisma.integrationErrorLog.create({
            data: {
                source,
                message,
                context: context ? JSON.parse(JSON.stringify(context)) : undefined,
            },
        });

        // ponytail: cheap to run on each (rare) write.
        await purgeOldIntegrationErrors();
    } catch (loggingError) {
        console.error("Failed to log integration error to database:", loggingError);
        console.error("Original error:", error);
    }
}
