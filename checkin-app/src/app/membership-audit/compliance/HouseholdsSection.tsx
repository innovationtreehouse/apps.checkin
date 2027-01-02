"use client";

import { Badge, Card, Group, Paper, Stack, Text } from "@mantine/core";
import { formatPhone } from "@/lib/phone";
import { formatDateOnly } from "@/lib/time";
import type { HouseholdReason } from "@/lib/membership/compliance/households";
import type { Household } from "./compliance";
import { householdLabel } from "@/lib/household/label";

// Reason tag -> human label + badge color. Keys mirror the endpoint's tags.
const REASON: Record<HouseholdReason, { label: string; color: string }> = {
  STALE_BG: { label: "Background check expired", color: "orange" },
  BG_AWAITING_REVIEWER: { label: "Check waiting for a reviewer", color: "blue" },
  BG_DISPUTED: { label: "Background check disputed", color: "red" },
  STUCK_BG_CLEARANCE: { label: "Stuck at BG clearance", color: "yellow" },
};

export function HouseholdsSection({ households }: { households: Household[] }) {
  if (households.length === 0) return null;
  return (
    <Stack gap="sm">
      {households.map((h) => (
        <Card key={h.id} withBorder radius="md" padding="lg">
          <Group justify="space-between" wrap="wrap" mb="xs">
            <Text fw={600} fz="lg">{householdLabel(h)}</Text>
            <Group gap="xs">
              {h.reasons.map((r) => {
                const meta = REASON[r] ?? { label: r, color: "gray" };
                return (
                  <Badge key={r} color={meta.color} variant="light">{meta.label}</Badge>
                );
              })}
            </Group>
          </Group>
          {h.reasons.includes("STALE_BG") && (
            <Text size="sm" c="dimmed" mb="xs">
              Last background check:{" "}
              {h.lastBackgroundCheck ? formatDateOnly(h.lastBackgroundCheck) : "Never"}
            </Text>
          )}
          <Text size="sm" c="dimmed" mb="xs">Household Leads:</Text>
          {h.leads.length > 0 ? (
            <Stack gap="xs">
              {h.leads.map((l) => (
                <Paper key={l.id} withBorder radius="sm" p="xs">
                  <Text fw={500}>{l.name || l.email || `Person #${l.id}`}</Text>
                  <Text size="sm" c="dimmed">Phone: {l.phone ? formatPhone(l.phone) : "Not provided"}</Text>
                  {l.email && <Text size="sm" c="dimmed">Email: {l.email}</Text>}
                </Paper>
              ))}
            </Stack>
          ) : (
            <Text size="sm" c="red">No designated leads found.</Text>
          )}
        </Card>
      ))}
    </Stack>
  );
}
