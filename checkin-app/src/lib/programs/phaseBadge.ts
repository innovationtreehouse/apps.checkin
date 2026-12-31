import type { ProgramPhase } from "@/generated/prisma/client";

/** Label and badge color for each program phase. */
export const PHASE_BADGE: Record<ProgramPhase, { label: string; color: string }> = {
  PLANNING: { label: "Planning", color: "yellow" },
  UPCOMING: { label: "Upcoming", color: "blue" },
  RUNNING: { label: "Running", color: "green" },
  FINISHED: { label: "Finished", color: "gray" },
};
