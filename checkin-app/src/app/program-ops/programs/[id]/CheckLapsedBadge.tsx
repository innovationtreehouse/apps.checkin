import { Badge } from '@mantine/core';
import type { ProgramDetail } from './page';

/** The staff whose background check has lapsed, as far as this viewer is told. */
export function lapsedCheckIds(program: Pick<ProgramDetail, 'staffChecks'>): ReadonlySet<number> {
  return new Set((program.staffChecks ?? []).filter(c => c.bgCheckLapsed).map(c => c.personId));
}

export function CheckLapsedBadge() {
  return <Badge color="orange" variant="light" size="sm">Check lapsed</Badge>;
}
