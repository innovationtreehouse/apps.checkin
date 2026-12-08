"use client";

import { Badge, Card, Center, Group, Loader, Stack, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";
import { useOrgTime } from "@/components/TimezoneProvider";

// Mirrors withAcknowledgements in lib/lifecycleDrift.ts (dates arrive JSON-serialized).
type LifecycleViolation = {
  model: "ProgramParticipant" | "OrgMembershipProcess";
  key: string;
  status: string;
  invariant: string;
  acknowledgement: { by: string; at: string; note: string | null } | null;
};

/**
 * System Status "Lifecycle" panel: read-only view of
 * the current off-diagram rows across both lifecycle machines, from the same
 * `validate()` the reconciler cron uses. A row dismissed on the Problems list
 * stays here, greyed, with who dismissed it, when, and their note.
 */
export function LifecycleDriftPanel() {
  const { formatDateTime } = useOrgTime();
  const { data, error, reload } = useLoad<{ violations: LifecycleViolation[]; scanned: number }>("/api/system-status/lifecycle");

  if (error) return <LoadError what="lifecycle status" message={error} onRetry={reload} />;
  if (!data) {
    return (
      <Center mih="30vh">
        <Loader />
      </Center>
    );
  }
  const { violations, scanned } = data;

  if (violations.length === 0) {
    return (
      <Card withBorder radius="md" padding="lg">
        <Text c="green">● No off-diagram rows — every lifecycle row validates clean.</Text>
        <Text size="sm" c="dimmed" mt="xs">
          Scanned {scanned} enrollment / membership rows against the state-machine invariants.
          The nightly reconciler auto-heals stranded holds and reports the rest here.
        </Text>
      </Card>
    );
  }

  return (
    <Stack>
      <Text size="sm" c="dimmed">
        {violations.length} off-diagram of {scanned} scanned. Enrollment I1 (stranded hold)
        auto-heals on the next reconciler run; the rest need a human.
      </Text>
      {violations.map((v) => (
        <Card key={`${v.model}:${v.key}:${v.invariant}`} withBorder radius="md" padding="md" opacity={v.acknowledgement ? 0.6 : 1}>
          <Group gap="xs" wrap="wrap">
            <Badge color={v.acknowledgement ? "gray" : "red"}>{v.invariant}</Badge>
            <Badge color="gray" variant="light">{v.model}</Badge>
            <Text size="sm">{v.key}</Text>
            <Text size="xs" c="dimmed">status {v.status}</Text>
          </Group>
          {v.acknowledgement && (
            <Text size="xs" c="dimmed" mt={4}>
              Acknowledged by {v.acknowledgement.by} on {formatDateTime(v.acknowledgement.at, { dateStyle: "medium", timeStyle: "short" })}
              {v.acknowledgement.note ? `: ${v.acknowledgement.note}` : ""}
            </Text>
          )}
        </Card>
      ))}
    </Stack>
  );
}
