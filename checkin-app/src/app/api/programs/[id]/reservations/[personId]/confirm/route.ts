import { handler, unauthorized } from "@/security/handler";
import { confirmReservation } from "@/lib/programs/reservations";
import { asApi, personIdParam, programIdParam } from "../../../reservationParams";

// The family confirms a reservation; the service re-reads the caller's age and household.
export const POST = handler<{ id: string; personId: string }>("POST /api/programs/[id]/reservations/[personId]/confirm", async ({ auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const personId = personIdParam(params.personId);
    return { ProgramParticipant: await asApi(() => confirmReservation(programId, personId, { id: auth.user.id })) };
});
