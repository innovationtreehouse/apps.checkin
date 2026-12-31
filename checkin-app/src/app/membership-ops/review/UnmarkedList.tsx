"use client";

import { useState } from "react";
import { Button, Card, Group, Stack, Text, Title } from "@mantine/core";
import { errorMessage, FAILURE_TEXT, HttpError, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import type { Person } from "./reviewQueue";

/** The people who need a check nobody has marked started; marking one puts their review in the queue. Renders nothing when there are none. */
export function UnmarkedList({ onMarked }: { onMarked: () => void }) {
  const { data, error, reload } = useLoad<{ queue?: Person[] }>("/api/membership/reviews?unmarked=1", { keepPrevious: true });
  const [busyId, setBusyId] = useState<number | null>(null);
  const people = data?.queue ?? [];

  const mark = async (personId: number) => {
    setBusyId(personId);
    try {
      await api("/api/membership/check-started", { method: "POST", body: JSON.stringify({ personId }) });
      showSuccess("Check marked started. It is now in the review queue.");
      onMarked();
      await reload();
    } catch (e) {
      const text = errorMessage(e);
      showError(text === FAILURE_TEXT ? "Could not mark the check started." : text);
      if (e instanceof HttpError) await reload();
    } finally {
      setBusyId(null);
    }
  };

  if (error) return <Stack mt="md"><LoadError what="the checks not marked started" message={error} onRetry={reload} /></Stack>;
  if (!people.length) return null;
  return (
    <Card withBorder radius="md" padding="lg" mt="md">
      <Title order={2} size="h4">Not marked started yet</Title>
      <Text size="sm" c="dimmed" mt={4}>
        These people need a background check: they are applying for membership, or are a household lead, a program
        adult or a position holder whose check isn&apos;t current. If one has started their check on Averity, mark
        it so reviewers can decide on it. Marking approves nothing.
      </Text>
      <Stack gap="sm" mt="md">
        {people.map((person) => {
          const label = person.name || person.email || `Person #${person.id}`;
          return (
            <Group key={person.id} justify="space-between" wrap="wrap">
              <div>
                <Text fw={600}>{label}</Text>
                {person.name && person.email && <Text size="sm" c="dimmed">{person.email}</Text>}
              </div>
              <Button size="xs" variant="default" aria-label={`Mark check started for ${label}`} disabled={busyId !== null} loading={busyId === person.id} onClick={() => mark(person.id)}>
                Mark check started
              </Button>
            </Group>
          );
        })}
      </Stack>
    </Card>
  );
}
