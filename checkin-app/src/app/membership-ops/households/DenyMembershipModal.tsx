"use client";

import { Button, Group, Modal, Text } from '@mantine/core';

export function DenyMembershipModal({ opened, onClose, onConfirm }: {
  opened: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={<Text span fw={700} fz="lg">Deny Membership</Text>}
      centered
    >
      <Text mb="lg">Deny membership for this household? Every member will be unable to log in.</Text>
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>Cancel</Button>
        <Button color="red" onClick={onConfirm}>Deny Membership</Button>
      </Group>
    </Modal>
  );
}
