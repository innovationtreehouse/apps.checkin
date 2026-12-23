import { isServiceError } from "@checkin/component-kit";
import { dismissProblem } from "@/lib/problems";
import { DISMISS_NOTE_MAX, SETTLE_ON_PAGE } from "@/lib/problemsLines";
import { mayRetry } from "@/lib/problemsRetryRoles";
import { ApiResponseError, badRequest, forbidden, handler, notFound, unauthorized } from "@/security/handler";

// Registry-governed (POST /api/system-status/problems/dismiss): sysadmin or Board, envelope 'results';
// whoever may retry an item may dismiss it (mayRetry). Body `{ library, step, id, note? }`, one item per press;
// a failed step needs the note, an alert does not. An item settled on its own page is refused.
const ENDPOINT = "POST /api/system-status/problems/dismiss";

type Item = { library: string; step: string; id: string };

function parseItem(body: unknown): Item | null {
    if (typeof body !== "object" || body === null) return null;
    const { library, step, id } = body as Record<string, unknown>;
    return typeof library === "string" && typeof step === "string" && typeof id === "string" ? { library, step, id } : null;
}

/** The trimmed note, undefined when absent or blank, null when it is not a string or too long. */
function parseNote(body: unknown): string | undefined | null {
    const note = (body as Record<string, unknown>).note;
    if (note === undefined || note === null) return undefined;
    if (typeof note !== "string") return null;
    const trimmed = note.trim();
    if (trimmed.length > DISMISS_NOTE_MAX) return null;
    return trimmed || undefined;
}

/** Takes one listed stuck item off the Problems list, audited with who pressed; 400 for a failed step with no note, 404 when it is not listed now, 409 when it is settled on its own page. */
export const POST = handler(ENDPOINT, async ({ req, auth }) => {
    if (auth.type !== "session") throw unauthorized();
    const body: unknown = await req.json().catch(() => null);
    const item = parseItem(body);
    if (!item) throw badRequest("Expected { library, step, id }");
    const note = parseNote(body);
    if (note === null) throw badRequest(`note must be text of at most ${DISMISS_NOTE_MAX} characters`);
    if (!mayRetry(auth.user, item)) throw forbidden();

    try {
        await dismissProblem(item, { userId: auth.user.id }, note);
    } catch (err) {
        if (isServiceError(err) && err.status === 404) throw notFound("That item is not on the Problems list");
        if (isServiceError(err) && err.status === 400) throw badRequest("A failed step needs a note saying how it was handled");
        if (isServiceError(err) && err.status === 409) throw new ApiResponseError(409, SETTLE_ON_PAGE);
        // The library's message can carry personal data, so only the item's names reach the log.
        throw new Error(`${item.library} dismiss of ${item.step} threw`);
    }
    return { ProblemDismissResult: [{ step: item.step, id: item.id, ok: true }] };
});
