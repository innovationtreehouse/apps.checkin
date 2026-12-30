import { handler, unauthorized } from "@/security/handler";
import { getLeadConflicts } from "@/lib/attendanceConflicts";
import type { ConflictsResponse } from "@/types/conflicts";

// List overlapping-visit conflicts in the caller's led programs. Read-only; never
// mutates. Any signed-in user may call — getLeadConflicts scopes to their own led
// events and returns [] for non-leads, so there's nothing to leak.
export const GET = handler("GET /api/my-programs/conflicts", async ({ auth }) => {
  if (auth.type !== "session") throw unauthorized();
  const conflicts: ConflictsResponse["conflicts"] = await getLeadConflicts(auth.user.id);
  return { AttendanceConflict: conflicts };
});
