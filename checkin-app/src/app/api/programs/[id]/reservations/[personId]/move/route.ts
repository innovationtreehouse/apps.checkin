import { handler, badRequest, unauthorized } from "@/security/handler";
import { bodyIdField } from "@/security/access-resolvers";
import { movePlace } from "@/lib/programs/reservations";
import { asApi, personIdParam, programIdParam } from "../../../reservationParams";

// Move person [personId]'s reservation from the body's fromProgramId to run [id].
export const POST = handler<{ id: string; personId: string }>("POST /api/programs/[id]/reservations/[personId]/move", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const toProgramId = programIdParam(params.id);
    const personId = personIdParam(params.personId);
    const body: unknown = await req.json().catch(() => null);
    const fromProgramId = bodyIdField(body, "fromProgramId");
    if (fromProgramId === null) throw badRequest("Send fromProgramId, the run the place moves from.");
    return { ReservationBatch: await asApi(() => movePlace(fromProgramId, toProgramId, personId, auth.user.id)) };
});
