import { handler, unauthorized } from "@/security/handler";
import { getLeadConflicts, type AttendanceConflict } from "@/lib/attendanceConflicts";

export type ConflictsResponse = { conflicts: AttendanceConflict[] };

// List overlapping-visit conflicts in the caller's led programs. Read-only; never
// mutates. Any signed-in user may call — getLeadConflicts scopes to their own led
// events and returns [] for non-leads, so there's nothing to leak.
export const GET = handler("GET /api/my-programs/conflicts", async ({ auth }) => {
  if (auth.type !== "session") throw unauthorized();
  const conflicts = await getLeadConflicts(auth.user.id);
  return { AttendanceConflict: conflicts };
});
