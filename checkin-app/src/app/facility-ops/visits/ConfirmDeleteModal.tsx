"use client";

import { Button, Group, Modal, Text } from '@mantine/core';

export function ConfirmDeleteModal({ opened, onClose, onConfirm }: {
  opened: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={<Text span fw={700} fz="lg">Delete Visit Record</Text>}
      centered
    >
      <Text mb="lg">
        Warning: You are permanently deleting a visit record using Admin overrides. This will be permanently logged.
      </Text>
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>Cancel</Button>
        <Button color="red" onClick={onConfirm}>Delete</Button>
      </Group>
    </Modal>
  );
}
