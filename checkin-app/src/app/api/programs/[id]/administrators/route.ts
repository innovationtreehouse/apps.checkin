import { handler, badRequest, unauthorized } from "@/security/handler";
import { appointAdministrator, listAdministrators, removeAdministrator } from "@/lib/programs/administrators";
import { asApi, personIdParam, programIdParam } from "../reservationParams";

type Params = { id: string };

// The program's leader, the Board or a sysadmin lists, appoints and removes administrators.
export const GET = handler<Params>("GET /api/programs/[id]/administrators", async ({ params }) => {
    const programId = programIdParam(params.id);
    const rows = await asApi(() => listAdministrators(programId));
    return { ProgramAdministrator: rows };
});

export const POST = handler<Params>("POST /api/programs/[id]/administrators", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const body: unknown = await req.json().catch(() => null);
    const raw = typeof body === "object" && body !== null && "personId" in body ? body.personId : undefined;
    if (!Number.isSafeInteger(raw) || Number(raw) <= 0) throw badRequest("Send the personId to appoint.");
    return { ProgramAdministrator: await asApi(() => appointAdministrator(programId, Number(raw), auth.user.id)) };
});

// The administrator to remove is named by ?personId=.
export const DELETE = handler<Params>("DELETE /api/programs/[id]/administrators", async ({ req, auth, params }) => {
    if (auth.type !== "session") throw unauthorized();
    const programId = programIdParam(params.id);
    const personId = personIdParam(new URL(req.url).searchParams.get("personId") ?? "");
    await asApi(() => removeAdministrator(programId, personId, auth.user.id));
    return {};
});
