"use client";

import { useState } from "react";
import { Badge, SegmentedControl, Stack, Text, Title } from "@mantine/core";
import { formatDateOnly } from "@/lib/time";
import { membershipYearLabel } from "@/lib/programYear";
import type { PositionCheckStanding, PositionHolderRow } from "@/lib/membership/positionHolders";
import { ComplianceCard } from "./ComplianceCard";

const STANDING: Record<PositionCheckStanding, { label: string; color: string }> = {
  CURRENT: { label: "Current", color: "green" },
  NOT_CURRENT: { label: "Not current", color: "orange" },
  NO_CHECK: { label: "No check", color: "red" },
  BOARD_DECISION_NEEDED: { label: "Board decision needed", color: "yellow" },
  NO_AGE: { label: "No age on file", color: "grape" },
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
        Volunteers, program leaders, bucket owners and treasurers, tool certifiers, and everyone with
        a role. A check is current when it is valid at the start of the membership year the person
        serves in. Warn-only — nothing is blocked.
      </Text>
      <SegmentedControl
        value={show}
        onChange={setShow}
        data={[
          { value: "attention", label: "Needs attention" },
          { value: "current", label: "Current" },
          { value: "all", label: "All" },
        ]}
        maw={480}
      />
      {shown.length === 0 && <Text c="dimmed" size="sm">Nobody in this view.</Text>}
      {shown.map((r) => (
        <ComplianceCard
          key={r.personId}
          name={r.name}
          aside={<Badge color={STANDING[r.standing].color} variant="light">{STANDING[r.standing].label}</Badge>}
        >
          <Text size="sm" c="dimmed">{r.positions.map((p) => p.label).join(" · ")}</Text>
          <Text size="sm" c="dimmed">
            Judged for {membershipYearLabel(r.year)} · Last check:{" "}
            {r.lastBackgroundCheck ? formatDateOnly(r.lastBackgroundCheck) : "Never"} · Household #{r.householdId}
          </Text>
        </ComplianceCard>
      ))}
    </Stack>
  );
}
