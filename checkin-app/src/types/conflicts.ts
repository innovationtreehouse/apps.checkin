import type { AttendanceConflict } from "@/lib/attendanceConflicts";

/** GET /api/my-programs/conflicts */
export type ConflictsResponse = { conflicts: AttendanceConflict[] };
