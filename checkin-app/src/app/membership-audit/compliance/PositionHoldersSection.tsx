"use client";

import { useState } from "react";
import { Badge, Card, Group, SegmentedControl, Stack, Text, Title } from "@mantine/core";
import { formatDateOnly } from "@/lib/time";
import { membershipYearLabel } from "@/lib/programYear";
import type { PositionCheckStanding, PositionHolderRow } from "@/lib/membership/positionHolders";

const STANDING: Record<PositionCheckStanding, { label: string; color: string }> = {
  CURRENT: { label: "Current", color: "green" },
  NOT_CURRENT: { label: "Not current", color: "orange" },
  NO_CHECK: { label: "No check", color: "red" },
};

/** Everyone holding a position that needs a current check, filterable by whether it is current. */
export function PositionHoldersSection({ rows }: { rows: PositionHolderRow[] }) {
  const [show, setShow] = useState("attention");
  if (rows.length === 0) return null;
  const shown = rows.filter((r) => show === "all" || (show === "current") === (r.standing === "CURRENT"));
  return (
    <Stack gap="sm">
      <Title order={4}>Positions that need a current background check</Title>
      <Text c="dimmed" size="sm">
        Volunteers, program leaders, bucket owners and treasurers, and everyone with a role. A check
        is current when it is valid at the start of the membership year the person serves in.
        Warn-only — nothing is blocked.
      </Text>
      <SegmentedControl
        value={show}
        onChange={setShow}
        data={[
          { value: "attention", label: "Not current or no check" },
          { value: "current", label: "Current" },
          { value: "all", label: "All" },
        ]}
        maw={480}
      />
      {shown.length === 0 && <Text c="dimmed" size="sm">Nobody in this view.</Text>}
      {shown.map((r) => (
        <Card key={r.personId} withBorder radius="md" padding="lg">
          <Group justify="space-between" wrap="wrap">
            <div>
              <Text fw={600} fz="lg">{r.name}</Text>
              <Text size="sm" c="dimmed">{r.positions.map((p) => p.label).join(" · ")}</Text>
              <Text size="sm" c="dimmed">
                Judged for {membershipYearLabel(r.year)} · Last check:{" "}
                {r.lastBackgroundCheck ? formatDateOnly(r.lastBackgroundCheck) : "Never"} · Household #{r.householdId}
              </Text>
            </div>
            <Badge color={STANDING[r.standing].color} variant="light">{STANDING[r.standing].label}</Badge>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}
