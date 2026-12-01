"use client";

import { Badge, Card, Group, Stack, Text, Title } from "@mantine/core";
import { formatDateOnly } from "@/lib/time";
import type { UpcomingLapses } from "@/lib/membership/upcomingCheckLapses";

/** Check-obligated adults whose background check counts today and lapses before the next membership year. */
export function UpcomingLapsesSection({ lapses }: { lapses: UpcomingLapses }) {
  return (
    <Stack gap="sm" id="upcoming-lapses">
      <Title order={4}>Background checks lapsing before the next membership year</Title>
      {!lapses.policySet ? (
        <Text c="dimmed" size="sm">
          The membership-year boundary or the background-check recheck window is not set in Board settings, so no lapse dates can be worked out.
        </Text>
      ) : (
        <>
          <Text c="dimmed" size="sm">
            People 18 or older in a program or holding a position whose check is valid today but will no longer count on{" "}
            {formatDateOnly(lapses.boundary, { dateStyle: "medium" })}, when the next membership year starts. Nothing is opened or sent from here.
          </Text>
          {lapses.people.length === 0 && <Text size="sm">No checks lapse before then.</Text>}
          {lapses.people.map((p) => (
            <Card key={p.personId} withBorder radius="md" padding="lg">
              <Group justify="space-between" wrap="wrap">
                <div>
                  <Text fw={600} fz="lg">{p.name}</Text>
                  <Text size="sm" c="dimmed">
                    Checked {formatDateOnly(p.lastBackgroundCheck)} · Lapses {formatDateOnly(p.lapsesOn)} · Household #{p.householdId}
                  </Text>
                </div>
                <Badge color="yellow" variant="light">Lapses {formatDateOnly(p.lapsesOn)}</Badge>
              </Group>
            </Card>
          ))}
        </>
      )}
    </Stack>
  );
}
