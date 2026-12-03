import { handler } from "@/security/handler";
import { carryOverCandidates } from "@/lib/programs/reservations";
import { asApi, programIdParam } from "../reservationParams";

// The previous run's roster, read only through run [id]'s previousRunId, with a verdict per person.
export const GET = handler<{ id: string }>("GET /api/programs/[id]/carry-over", async ({ params }) => {
    const programId = programIdParam(params.id);
    return { CarryOverCandidate: await asApi(() => carryOverCandidates(programId)) };
});
