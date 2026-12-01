import { deliverEmail } from './emailTransport';

export { createSendGate, EMAIL_SENDS_PER_SECOND, maskRecipient } from './emailTransport';

/** Send an email via Resend; resolves whether it was sent and never rejects. See deliverEmail. */
export async function sendEmail(to: string, rawSubject: string, html: string, headers?: Record<string, string>): Promise<boolean> {
    return (await deliverEmail(to, rawSubject, html, headers ? { headers } : {})).outcome === "sent";
}

/**
 * Run async tasks in chunks, pausing `gapMs` between chunks, to bound fan-out
 * concurrency. sendEmail's own gate enforces the provider rate limit. Assumes
 * each task already swallows its own errors (sendEmail resolves false, never rejects),
 * so nothing is caught here. Order of results matches order of tasks.
 */
export async function runPaced<T>(
    tasks: Array<() => Promise<T>>,
    chunkSize = 5,
    gapMs = 1000,
): Promise<T[]> {
    const results: T[] = [];
    for (let i = 0; i < tasks.length; i += chunkSize) {
        const chunk = tasks.slice(i, i + chunkSize);
        results.push(...await Promise.all(chunk.map((t) => t())));
        if (i + chunkSize < tasks.length) {
            await new Promise((r) => setTimeout(r, gapMs));
        }
    }
    return results;
}
