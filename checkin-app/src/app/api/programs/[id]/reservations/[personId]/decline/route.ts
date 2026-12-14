import { handler, unauthorized } from "@/security/handler";
import { declineReservation } from "@/lib/programs/reservations";
import { asApi, personIdParam, programIdParam } from "../../../reservationParams";

// The family declines a reservation; the service re-reads the caller's age and household.
export const POST = handler<{ id: string; personId: string }>("POST /api/programs/[id]/reservations/[personId]/decline", async ({ auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const personId = personIdParam(params.personId);
    await asApi(() => declineReservation(programId, personId, { id: auth.user.id }));
    return {};
});
