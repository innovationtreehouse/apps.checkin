import { handler, badRequest, unauthorized } from "@/security/handler";
import { reservePlaces } from "@/lib/programs/reservations";
import { asApi, programIdParam } from "../reservationParams";

// Reserve one person ({ personId }) or the ticked carry-over list ({ personIds }) on run [id].
export const POST = handler<{ id: string }>("POST /api/programs/[id]/reservations", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const body: unknown = await req.json().catch(() => null);
    const personIds = readPersonIds(body);
    if (!personIds) throw badRequest("Send personId, or personIds as a list of person ids.");
    return { ReservationBatch: await asApi(() => reservePlaces(programId, personIds, auth.user.id)) };
});

function readPersonIds(body: unknown): number[] | null {
    if (typeof body !== "object" || body === null) return null;
    const raw = "personIds" in body ? body.personIds : "personId" in body ? [body.personId] : null;
    if (!Array.isArray(raw) || !raw.every((id): id is number => Number.isSafeInteger(id) && id > 0)) return null;
    return raw;
}
