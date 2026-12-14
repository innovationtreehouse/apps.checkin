import { NextResponse } from "next/server";
import { withAuth } from "@/lib/auth";
import { todoCounts, type TodoCountsResponse } from "@/lib/nav/todoCounts";

export const GET = withAuth({}, async (_req, auth) => {
    const body: TodoCountsResponse = { ...(await todoCounts(auth.user)), personId: auth.user.id };
    return NextResponse.json(body);
});
