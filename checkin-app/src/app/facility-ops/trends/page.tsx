"use client";

import { useState } from "react";
import type { VisitSource } from "@/generated/prisma/client";
import { Card, Group, SegmentedControl, Select, SimpleGrid, Stack, Switch, Table, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useRequireRole } from "@/hooks/useRequireRole";
import { useLoad } from "@/lib/api";
import { FACILITY_AGGREGATE_ROLES } from "@/lib/nav/sections/facilityOps";

import { PageLoader } from "@/components/ui/PageLoader";
import { useDisplayTimezone } from "@/components/TimezoneProvider";
import { getPeriodStart, type PeriodType } from "@/lib/timePeriods";

interface TrendBucket {
  label: string;
  periodStart: string;
  uniqueNotEnrolled: number;
  uniqueParticipants: number;
  totalNotEnrolledHours: number;
  totalParticipantHours: number;
  structuredHours: number;
  unstructuredHours: number;
  bySource: Record<string, number>;
}

interface ProgramOption {
  id: number;
  name: string;
}

// Hours-only breakdown (see bySource on the route's TrendBucket) — per-source
// unique-people counts would double-count anyone with more than one source in
// the same window, so this axis never touches the not-enrolled/participant stats.
const SOURCE_LABELS: Record<VisitSource | "UNSPECIFIED", string> = {
  SCANNER: "Scanner",
  WEB: "Web (legacy)",
  TYPED: "Typed",
  LEAD_MARKED: "Staff-Marked",
  FACILITY_CLOSE: "Facility Close",
  AUTO_CLOSE: "Auto Close",
  UNSPECIFIED: "Unspecified",
};
// Widened for string keys: a source with no label here shows as itself.
const sourceLabels: Partial<Record<string, string>> = SOURCE_LABELS;

export default function ParticipationTrendsPage() {
  const { ready, loading: authLoading } = useRequireRole(FACILITY_AGGREGATE_ROLES);
  const timeZone = useDisplayTimezone();

  const [period, setPeriod] = useState<PeriodType>("month");
  const [programId, setProgramId] = useState<string>("");
  const [showSource, setShowSource] = useState(false);
  // A failed list leaves the aggregate view, which is the page's default.
  const { data: programs } = useLoad<ProgramOption[]>(ready ? "/api/programs" : null);

  const params = new URLSearchParams({ period });
  if (programId) params.set("programId", programId);
  const { data, error, reload } = useLoad<{ buckets?: TrendBucket[]; totals?: TrendBucket | null; period?: PeriodType }>(ready ? `/api/facility/trends?${params}` : null);
  const buckets = data?.buckets ?? [];
  const totals = data?.totals ?? null;
  const currentPeriodStart = getPeriodStart(new Date(), data?.period ?? period, timeZone).toISOString();

  if (authLoading) {
    return <PageLoader />;
  }

  if (!ready) return null;

  const fmtHours = (h: number) => {
    if (h === 0) return "0";
    if (h < 1) return `${Math.round(h * 60)}m`;
    return h.toFixed(1);
  };

  const stats: { value: string | number; label: string }[] = totals ? [
    { value: totals.uniqueNotEnrolled, label: "Not enrolled" },
    { value: totals.uniqueParticipants, label: "Unique Participants" },
    { value: fmtHours(totals.totalNotEnrolledHours), label: "Not Enrolled Hours" },
    { value: fmtHours(totals.totalParticipantHours), label: "Participant Hours" },
    { value: fmtHours(totals.structuredHours), label: "Program Hours" },
    { value: fmtHours(totals.unstructuredHours), label: "Unstructured Hours" },
  ] : [];

  return (
    <Stack>
      <Text c="dimmed">Facility usage metrics across time periods and programs. Only counts completed visits.</Text>

      <Group justify="space-between" wrap="wrap">
        <SegmentedControl
          value={period}
          onChange={(v) => setPeriod(v as PeriodType)}
          data={[
            { label: "Week", value: "week" },
            { label: "Month", value: "month" },
            { label: "Quarter", value: "quarter" },
            { label: "Year", value: "year" },
          ]}
        />
        <Select
          value={programId}
          onChange={(v) => setProgramId(v ?? "")}
          allowDeselect={false}
          w={280}
          data={[
            { value: "", label: "All Programs (Aggregate)" },
            ...(programs ?? []).map((p) => ({ value: String(p.id), label: p.name })),
          ]}
        />
        <Switch
          label="Show hours by source"
          checked={showSource}
          onChange={(e) => setShowSource(e.currentTarget.checked)}
        />
      </Group>

      {error ? (
        <LoadError what="the trends" message={error} onRetry={reload} />
      ) : !data ? (
        <PageLoader />
      ) : (
        <>
      {totals && (
        <SimpleGrid cols={{ base: 2, sm: 3, md: 6 }}>
          {stats.map((s) => (
            <Card key={s.label} withBorder radius="md" padding="md" ta="center">
              <Text fz="xl" fw={800}>{s.value}</Text>
              <Text size="xs" c="dimmed" tt="uppercase">{s.label}</Text>
            </Card>
          ))}
        </SimpleGrid>
      )}

      <Table.ScrollContainer minWidth={700}>
        <Table verticalSpacing="sm" highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Period</Table.Th>
              <Table.Th>Not enrolled</Table.Th>
              <Table.Th>Participants</Table.Th>
              <Table.Th>Not enr. Hours</Table.Th>
              <Table.Th>Part. Hours</Table.Th>
              <Table.Th>Program</Table.Th>
              <Table.Th>Unstructured</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {buckets.length === 0 ? (
              <Table.Tr>
                <Table.Td colSpan={7} ta="center">
                  <Text c="dimmed" py="md">No visit data found for this time range.</Text>
                </Table.Td>
              </Table.Tr>
            ) : (
              buckets.map((b) => (
                <Table.Tr key={b.periodStart}>
                  <Table.Td>{b.periodStart === currentPeriodStart ? `${b.label} (so far)` : b.label}</Table.Td>
                  <Table.Td>{b.uniqueNotEnrolled}</Table.Td>
                  <Table.Td>{b.uniqueParticipants}</Table.Td>
                  <Table.Td>{fmtHours(b.totalNotEnrolledHours)}</Table.Td>
                  <Table.Td>{fmtHours(b.totalParticipantHours)}</Table.Td>
                  <Table.Td>{fmtHours(b.structuredHours)}</Table.Td>
                  <Table.Td>{fmtHours(b.unstructuredHours)}</Table.Td>
                </Table.Tr>
              ))
            )}
          </Table.Tbody>
          {totals && buckets.length > 0 && (
            <Table.Tfoot>
              <Table.Tr>
                <Table.Th>Total</Table.Th>
                <Table.Th>{totals.uniqueNotEnrolled}</Table.Th>
                <Table.Th>{totals.uniqueParticipants}</Table.Th>
                <Table.Th>{fmtHours(totals.totalNotEnrolledHours)}</Table.Th>
                <Table.Th>{fmtHours(totals.totalParticipantHours)}</Table.Th>
                <Table.Th>{fmtHours(totals.structuredHours)}</Table.Th>
                <Table.Th>{fmtHours(totals.unstructuredHours)}</Table.Th>
              </Table.Tr>
            </Table.Tfoot>
          )}
        </Table>
      </Table.ScrollContainer>

      {showSource && totals && (
        <Table.ScrollContainer minWidth={300}>
          <Table verticalSpacing="sm" highlightOnHover>
            <Table.Caption>Hours by source, across all periods shown above. Not a breakdown of unique people — one person can appear under more than one source.</Table.Caption>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Source</Table.Th>
                <Table.Th>Hours</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {Object.entries(totals.bySource)
                .sort(([, a], [, b]) => b - a)
                .map(([source, hours]) => (
                  <Table.Tr key={source}>
                    <Table.Td>{sourceLabels[source] ?? source}</Table.Td>
                    <Table.Td>{fmtHours(hours)}</Table.Td>
                  </Table.Tr>
                ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
        </>
      )}
    </Stack>
  );
}
