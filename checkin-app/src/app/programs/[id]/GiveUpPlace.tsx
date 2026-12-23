"use client";

import { useState } from 'react';
import { Anchor, Button, Group, Modal, Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { errorMessage, showError, showSuccess } from '@checkin/component-ui';
import { api } from '@/lib/api';
import { notifyNavRefresh } from '@/lib/nav-refresh';

/** Lets a household lead end a place that cost nothing, with the roster's choice: "remove" deletes it, "withdraw" keeps it as history. */
export function GiveUpPlace({ programId, personId, name, onChanged }: {
  programId: number;
  personId: number;
  name: string;
  onChanged: () => Promise<void>;
}) {
  const [opened, { open, close }] = useDisclosure(false);
  const [busy, setBusy] = useState(false);

  const giveUp = async (mode: 'remove' | 'withdraw') => {
    setBusy(true);
    try {
      await api(`/api/programs/${programId}/participants`, { method: 'DELETE', body: JSON.stringify({ personId, mode }) });
      close();
      showSuccess(`${name}'s place is given up.`);
      notifyNavRefresh();
      await onChanged();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Anchor component="button" type="button" size="sm" aria-label={`Give up ${name}'s place`} onClick={open}>Give up this place</Anchor>
      <Modal opened={opened} onClose={close} title={`Give up ${name}'s place?`} centered>
        <Text size="sm" mb="lg">
          The place is given up at once and may go to someone else. Did {name} take part? A withdrawal keeps
          their enrollment as history; removing deletes it as if they never enrolled.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={close}>Cancel</Button>
          <Button color="red" variant="light" disabled={busy} onClick={() => void giveUp('remove')}>Never took part: remove</Button>
          <Button color="red" disabled={busy} onClick={() => void giveUp('withdraw')}>Withdrew: keep history</Button>
        </Group>
      </Modal>
    </>
  );
}
