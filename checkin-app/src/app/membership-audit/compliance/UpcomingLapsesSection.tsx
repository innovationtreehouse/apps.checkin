"use client";

import { Badge, Stack, Text, Title } from "@mantine/core";
import { formatDateOnly } from "@/lib/time";
import { ComplianceCard } from "./ComplianceCard";
import type { UpcomingLapses } from "@/lib/membership/upcomingCheckLapses";

/** Check-obligated adults whose background check counts today and lapses when the next membership year starts. */
export function UpcomingLapsesSection({ lapses }: { lapses: UpcomingLapses }) {
  return (
    <Stack gap="sm" id="upcoming-lapses">
      <Title order={4}>Background checks lapsing when the next membership year starts</Title>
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
          {lapses.people.length === 0 && <Text size="sm">No checks lapse then.</Text>}
          {lapses.people.map((p) => (
            <ComplianceCard
              key={p.personId}
              name={p.name}
              aside={<Badge color="yellow" variant="light">Lapses {formatDateOnly(p.lapsesOn)}</Badge>}
            >
              <Text size="sm" c="dimmed">
                Checked {formatDateOnly(p.lastBackgroundCheck)} · Household #{p.householdId}
              </Text>
            </ComplianceCard>
          ))}
        </>
      )}
    </Stack>
  );
}
