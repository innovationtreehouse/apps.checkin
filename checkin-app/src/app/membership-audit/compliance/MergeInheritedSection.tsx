"use client";

import { Badge, Card, Group, Stack, Text, Title } from "@mantine/core";
import { formatDateOnly } from "@/lib/time";
import type { MergeInheritedRow } from "./compliance";

export function MergeInheritedSection({ rows }: { rows: MergeInheritedRow[] }) {
  if (rows.length === 0) return null;
  return (
    <Stack gap="sm">
      <Title order={4}>Background-check dates inherited from a merge</Title>
      <Text c="dimmed" size="sm">
        These people took their background-check date from a record merged into theirs, and
        each row names that record. A merge of two different people would leave someone
        holding another person&apos;s check, so confirm the two records are the same person.
      </Text>
      {rows.map((p) => (
        <Card key={p.personId} withBorder radius="md" padding="lg">
          <Group justify="space-between" wrap="wrap">
            <div>
              <Text fw={600} fz="lg">{p.name}</Text>
              <Text size="sm" c="dimmed">
                Checked {formatDateOnly(p.lastBackgroundCheck)} · from {p.fromName}
                {" · "}Household #{p.householdId}
              </Text>
            </div>
            <Badge color="yellow" variant="light">Unverified provenance</Badge>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}
