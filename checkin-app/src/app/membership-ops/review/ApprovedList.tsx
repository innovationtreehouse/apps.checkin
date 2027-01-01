"use client";

import { Button, Card, Group, Stack, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { applicantLabel, decisionsSoFar, type QueueItem } from "./reviewQueue";

export function ApprovedList({ mineAnswer, mineError, reloadMine, busyId, canReset, onUndo, onReset, onCloseWrongPerson }: {
  mineAnswer: { queue?: QueueItem[] } | null;
  mineError: string | null;
  reloadMine: () => void;
  busyId: number | null;
  canReset: boolean;
  onUndo: (item: QueueItem) => void;
  onReset: (item: QueueItem) => void;
  onCloseWrongPerson: (item: QueueItem) => void;
}) {
  const mine = mineAnswer?.queue ?? [];
  return (
    <Stack mt="md">
      {mineError && <LoadError what="the reviews you approved" message={mineError} onRetry={reloadMine} />}
      {mineAnswer === null ? null : mine.length === 0 ? (
        <Text size="sm" c="dimmed">None — every review you approved has cleared.</Text>
      ) : mine.map((item) => (
        <Card key={item.id} withBorder radius="md" padding="lg" bg="var(--mantine-color-gray-0)">
          <Text fw={700}>{applicantLabel(item)}</Text>
          <Text size="xs" c="dimmed" mt={4}>
            You approved this. {decisionsSoFar(item)} of 2 decisions so far.
          </Text>
          <Group mt="sm">
            <Button size="xs" variant="default" loading={busyId === item.id} onClick={() => onUndo(item)}>
              Undo my approval
            </Button>
            {canReset ? (
              <>
                <Button size="xs" variant="default" loading={busyId === item.id} onClick={() => onReset(item)}>
                  Start review over
                </Button>
                <Button size="xs" variant="default" color="red" loading={busyId === item.id} onClick={() => onCloseWrongPerson(item)}>
                  Close: opened for the wrong person
                </Button>
              </>
            ) : (
              <Text size="xs" c="dimmed">A board member can start this review over.</Text>
            )}
          </Group>
        </Card>
      ))}
    </Stack>
  );
}
