import { handler, unauthorized } from "@/security/handler";
import { unreservePlace } from "@/lib/programs/reservations";
import { asApi, personIdParam, programIdParam } from "../../reservationParams";

// Unreserve: removes a RESERVED row only.
export const DELETE = handler<{ id: string; personId: string }>("DELETE /api/programs/[id]/reservations/[personId]", async ({ auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const personId = personIdParam(params.personId);
    await asApi(() => unreservePlace(programId, personId, auth.user.id));
    return {};
});
