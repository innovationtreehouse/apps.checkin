"use client";

import Link from "next/link";
import { Button, Group } from "@mantine/core";
import { CountBadge } from "@/components/ui/CountBadge";
import { useTodoCounts } from "@/hooks/useTodoCounts";

/**
 * In-app red-dot indicators on the home page: the board's blocked applications, from the
 * same counts as the menu. Renders nothing when there's nothing to show.
 */
export default function Notifications() {
  const blocked = useTodoCounts(true)?.admin?.membership ?? 0;
  if (blocked === 0) return null;

  return (
    <Group gap="sm" wrap="wrap">
      <Button
        component={Link}
        href="/membership-ops/applications"
        variant="light"
        color="red"
        rightSection={<CountBadge intent="alert">{blocked}</CountBadge>}
      >
        🚨 Blocked applications
      </Button>
    </Group>
  );
}
