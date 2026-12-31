"use client";

import { Alert, Select, Text } from '@mantine/core';
import { LoadError } from '@checkin/component-ui';
import { useLoad } from '@/lib/api';
import { membershipYearLabel, programYearsTouched } from '@/lib/programYear';
import { judgeProgramYear, YEAR_FROM_THE_BOARD, type ProgramYearInput } from '@/lib/programs/rules/programEdit';

type MembershipSettingsAnswer = { settings?: { BoardSettings?: { orgMembershipYearBoundary?: string | null } } };

export type YearBoundary = { boundary: Date | null; error: string | null; reload: () => Promise<void> };

/** The Board's membership-year boundary, for a viewer who may read board settings. */
export function useMembershipYearBoundary(enabled: boolean): YearBoundary {
  const { data, error, reload } = useLoad<MembershipSettingsAnswer>(enabled ? '/api/settings/membership' : null);
  const b = data?.settings?.BoardSettings?.orgMembershipYearBoundary;
  return { boundary: b ? new Date(b) : null, error, reload };
}

/** A failed boundary read, shown where the year field would be, since crossing dates can't be told without it. */
export function YearBoundaryError({ load }: { load: YearBoundary }) {
  return load.error ? <LoadError what="the membership year boundary" message={load.error} onRetry={load.reload} /> : null;
}

// A half-typed start year touches thousands of membership years, too many to list.
const MAX_YEARS_LISTED = 5;
const TOO_MANY_YEARS = `These dates cover more than ${MAX_YEARS_LISTED} membership years. Check the dates.`;
export const tooManyYears = (years: number[]) => years.length > MAX_YEARS_LISTED;

/** The membership years the form's dates touch; empty while the dates or the boundary are unknown. */
export function formYearsTouched(boundary: Date | null, startAt: string, endAt: string): number[] {
  if (!boundary || !startAt || !endAt || endAt < startAt) return [];
  return programYearsTouched(boundary, new Date(startAt), new Date(endAt));
}

/** Why the server would refuse the membership year for the form's dates; null when it wouldn't, or while the dates or the boundary are unknown. */
export function formYearRefusal(boundary: Date | null, startAt: string, endAt: string, input: Omit<ProgramYearInput, 'startAt' | 'endAt'>): string | null {
  const years = formYearsTouched(boundary, startAt, endAt);
  if (!boundary || years.length === 0) return null;
  const year = judgeProgramYear(boundary, { ...input, startAt: new Date(startAt), endAt: new Date(endAt) });
  if (year.ok) return null;
  return tooManyYears(years) ? TOO_MANY_YEARS : year.message;
}

/**
 * Shown only when the dates cross the boundary. The Board records the year from
 * the budget approval; anyone else reads it, or is told to ask the Board.
 */
export function ProgramYearField({ years, value, onChange, canEdit, error }: {
  years: number[];
  value: number | null;
  onChange: (year: number | null) => void;
  canEdit: boolean;
  error?: string | null;
}) {
  if (years.length < 2) return null;
  if (tooManyYears(years)) return <Text size="sm" c="red">{TOO_MANY_YEARS}</Text>;
  const stated = value != null && years.includes(value) ? value : null;
  if (!canEdit) {
    return stated != null
      ? <Text size="sm">Membership year: {membershipYearLabel(stated)} (set by the Board)</Text>
      : <Alert color="yellow" variant="light">{YEAR_FROM_THE_BOARD}</Alert>;
  }
  return (
    <Select
      label="Membership year"
      description="These dates cross the membership year boundary. Copy the year from the program's budget approval."
      required
      placeholder="Choose the year"
      data={years.map((y) => ({ value: String(y), label: membershipYearLabel(y) }))}
      value={stated != null ? String(stated) : null}
      onChange={(v) => onChange(v ? Number(v) : null)}
      error={error}
    />
  );
}
