"use client";

import { Anchor, Button, Card, Group, Stack, Text } from "@mantine/core";
import Link from "next/link";
import { confirmResetReview } from "./applicationConfirms";
import { processLabel, resetRefusal, reviewRejection, type ProcessRow } from "./applicationRows";

const STATE_LABEL = { waiting: "Waiting for a second reviewer", split: "Split, needs a reset" } as const;

/**
 * The Board's list of check reviews one reviewer has rejected and nobody has decided
 * yet, with what the Board can do about each. `rows` leaves out the viewer's own household.
 */
export function UndecidedRejections({ rows, busyId, onJump, resetReview }: {
  rows: readonly ProcessRow[];
  busyId: number | null;
  onJump: (id: number) => void;
  resetReview: (processId: number, reason: string, wrongPerson: boolean) => void;
}) {
  const undecided = rows.flatMap((r) => {
    const state = reviewRejection(r);
    return state === "waiting" || state === "split" ? [{ r, state }] : [];
  });
  if (undecided.length === 0) return null;
  return (
    <Card withBorder radius="md" padding="lg" component="section" aria-label="Undecided rejections">
      <Text fw={700} fz="lg">Undecided rejections</Text>
      <Text size="sm" c="dimmed" mb="md">
        One reviewer rejected each of these background checks. Nothing is decided yet, so please don&apos;t discuss
        them outside the Board and the background-check reviewers.
      </Text>
      <Stack gap="sm">
        {undecided.map(({ r, state }) => {
          const householdId = r.subjectPerson ? r.subjectPerson.householdId : r.requestedForHouseholdId;
          const bar = resetRefusal(r);
          return (
            <Group key={r.id} justify="space-between" wrap="wrap">
              <div>
                <Text fw={600}>{processLabel(r)}</Text>
                <Text size="sm">{STATE_LABEL[state]} · <Anchor component="button" type="button" size="sm" onClick={() => onJump(r.id)}>review #{r.id}</Anchor></Text>
                {bar && <Text size="xs" c="dimmed">{bar}</Text>}
              </div>
              <Group gap="xs">
                <Button size="xs" fz={15} variant="default" disabled={busyId === r.id || !!bar} onClick={() => confirmResetReview(r, (reason, wrongPerson) => resetReview(r.id, reason, wrongPerson))}>
                  Reset
                </Button>
                {householdId !== null && (
                  <Button size="xs" fz={15} variant="default" component={Link} href={`/membership-ops/households?q=${householdId}`}>
                    Revoke or deny membership
                  </Button>
                )}
              </Group>
            </Group>
          );
        })}
      </Stack>
    </Card>
  );
}
