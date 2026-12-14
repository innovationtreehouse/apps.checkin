"use client";

import type { ReactNode } from "react";
import { Badge, Card, Group, Stack, Text, Title } from "@mantine/core";
import { useOrgTime } from "@/components/TimezoneProvider";
import { membershipYearLabel } from "@/lib/programYear";
import { STAFF_ROLE_LABEL, type PersonRow } from "./compliance";

/** Person-scoped section (bg-needed / DOB-missing). Program people may not be in a
 *  member household, so these render on their own, keyed on the person. */
export function PersonSection({
  title,
  description,
  color,
  people,
  renderAction,
}: {
  title: string;
  description: string;
  color: string;
  people: PersonRow[];
  renderAction?: (p: PersonRow) => ReactNode;
}) {
  const { formatDate } = useOrgTime();
  if (people.length === 0) return null;
  return (
    <Stack gap="sm">
      <Title order={4}>{title}</Title>
      <Text c="dimmed" size="sm">{description}</Text>
      {people.map((p) => (
        <Card key={p.personId} withBorder radius="md" padding="lg">
          <Group justify="space-between" wrap="wrap">
            <div>
              <Text fw={600} fz="lg">{p.name}</Text>
              <Text size="sm" c="dimmed">
                {p.programs?.length
                  ? p.programs.map((s) => `${STAFF_ROLE_LABEL[s.role]}: ${s.programName} · `).join("")
                  : p.programName && `Program: ${p.programName} · `}{p.agreementYear != null && `Agreement for ${membershipYearLabel(p.agreementYear)} · `}{p.lastVisitAt && `Last free-time visit: ${formatDate(p.lastVisitAt, { dateStyle: "medium" })} · `}Household #{p.householdId}
              </Text>
            </div>
            <Group gap="sm">
              <Badge color={color} variant="light">{title}</Badge>
              {renderAction?.(p)}
            </Group>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}
