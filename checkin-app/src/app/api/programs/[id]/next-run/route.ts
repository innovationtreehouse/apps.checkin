import { handler, badRequest, unauthorized } from "@/security/handler";
import { startNextRun, type NextRunForm } from "@/lib/programs/nextRun";
import { asApi, programIdParam } from "../reservationParams";

// "Start next run": the Board creates and prices the run that follows [id].
export const POST = handler<{ id: string }>("POST /api/programs/[id]/next-run", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const body: unknown = await req.json().catch(() => null);
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw badRequest("Send the next run's dates and price.");
    const form: NextRunForm = body;
    return { ProgramCopyNotice: await asApi(() => startNextRun(programId, form, auth.user)) };
});
