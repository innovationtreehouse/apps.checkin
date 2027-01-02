"use client";

import { Button, Card, Group, Stack, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { applicantLabel, type QueueItem } from "./reviewQueue";

export function RejectedList({ rejectedAnswer, rejectedError, reloadRejected, busyId, onChangeToApprove }: {
  rejectedAnswer: { queue?: QueueItem[] } | null;
  rejectedError: string | null;
  reloadRejected: () => void;
  busyId: number | null;
  onChangeToApprove: (item: QueueItem) => void;
}) {
  const rejected = rejectedAnswer?.queue ?? [];
  return (
    <Stack mt="md">
      {rejectedError && <LoadError what="the reviews you rejected" message={rejectedError} onRetry={reloadRejected} />}
      {rejectedAnswer === null ? null : rejected.length === 0 ? (
        <Text size="sm" c="dimmed">None — no undecided review carries your rejection.</Text>
      ) : rejected.map((item) => (
        <Card key={item.id} withBorder radius="md" padding="lg" bg="var(--mantine-color-gray-0)">
          <Text fw={700}>{applicantLabel(item)}</Text>
          <Text size="xs" c="dimmed" mt={4}>You rejected this. It is undecided. If another reviewer approved it, only a Board reset or your change to approve moves it on.</Text>
          <Group mt="sm">
            <Button size="xs" variant="default" loading={busyId === item.id} onClick={() => onChangeToApprove(item)}>
              Change to approve
            </Button>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}
