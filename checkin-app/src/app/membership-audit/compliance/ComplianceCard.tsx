"use client";

import type { ReactNode } from "react";
import { Card, Group, Text } from "@mantine/core";

/** One row of a compliance section: a name with detail lines beneath it, and a badge or actions on the right. */
export function ComplianceCard({ name, aside, children }: { name: ReactNode; aside: ReactNode; children: ReactNode }) {
  return (
    <Card withBorder radius="md" padding="lg">
      <Group justify="space-between" wrap="wrap">
        <div>
          <Text fw={600} fz="lg">{name}</Text>
          {children}
        </div>
        {aside}
      </Group>
    </Card>
  );
}
