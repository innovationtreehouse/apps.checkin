"use client";

import type { ReactNode } from "react";
import { Card, Group, Paper, Stack, Text, TextInput, Title } from "@mantine/core";
import { useOrgTime } from "@/components/TimezoneProvider";
import type { BlanketStampedRow } from "./compliance";

// The board's cutoff for blanket-stamped background checks: a round date chosen to sit
// safely before the first affected clearance, not a boundary anything depends on. Shown
// as a hint rather than applied, so the list opens on everything.
const BLANKET_STAMP_CUTOFF = "2026-07-01";

export function BlanketStampedSection({ rows, clearedSince, onClearedSinceChange, failure, stale }: {
  rows: BlanketStampedRow[];
  clearedSince: string;
  onClearedSinceChange: (value: string) => void;
  failure: ReactNode;
  stale: boolean;
}) {
  const { formatDate } = useOrgTime();
  return (
    <Stack gap="sm">
      <Title order={4}>Background-check dates to confirm</Title>
      <Text c="dimmed" size="sm">
        These households had one check approved, but every lead was marked checked. Background-check
        dates cannot be changed in the app; a wrong one is corrected by hand in the database.
      </Text>
      <TextInput
        type="date"
        label="Cleared since"
        description={`Showing every clearance. Narrow to ${BLANKET_STAMP_CUTOFF} to hide anything predating the per-adult re-import.`}
        value={clearedSince}
        onChange={(e) => onClearedSinceChange(e.currentTarget.value)}
        maw={260}
      />
      {failure}
      <Stack gap="sm" aria-busy={stale} style={{ opacity: stale ? 0.5 : 1 }}>
        {rows.length === 0 ? (
          <Text c="dimmed" size="sm">Nothing to confirm in this range.</Text>
        ) : (
          rows.map((row) => (
            <Card key={row.processId} withBorder radius="md" padding="lg">
              <Text fw={600} fz="lg">{row.householdName}</Text>
              <Text size="sm" c="dimmed" mb="xs">
                Cleared {formatDate(row.bgClearedAt)}
                {row.leads.some((l) => l.likelySubject)
                  ? ""
                  : row.consentRecorded
                    ? " · consent recorded by someone outside this household"
                    : " · no consent recorded"}
              </Text>
              <Stack gap="xs">
                {row.leads.map((lead) => (
                  <Paper key={lead.personId} withBorder radius="sm" p="xs">
                    <Group justify="space-between" wrap="wrap">
                      <div>
                        <Text fw={500}>{lead.name}</Text>
                        <Text size="sm" c="dimmed">
                          {lead.likelySubject
                            ? "Submitted their own consent — likely the one who was checked"
                            : "No evidence either way — check the report"}
                        </Text>
                      </div>
                    </Group>
                  </Paper>
                ))}
              </Stack>
            </Card>
          ))
        )}
      </Stack>
    </Stack>
  );
}
