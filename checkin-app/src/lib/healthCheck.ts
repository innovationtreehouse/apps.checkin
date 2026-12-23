/**
 * One config-health check: an integration/env that must be wired for a feature to
 * work. `ok` is a boolean derived from presence checks (never a secret value);
 * `detail` is static English naming which env var or setting to set, and `href`
 * the page that sets it. Server-only — surfaced
 * to admins + board via /api/system-status/config-health (full list) and the nav
 * badge count in /api/nav/todo-counts.
 */
export type ConfigCheck = { id: string; label: string; ok: boolean; detail: string; href?: string };

const READ_TIMEOUT_MS = 5_000;

/** A live System Status read that gives up after five seconds, so an outage cannot hang the page. */
export function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not answer within ${READ_TIMEOUT_MS / 1000} seconds`)), READ_TIMEOUT_MS);
    });
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}
