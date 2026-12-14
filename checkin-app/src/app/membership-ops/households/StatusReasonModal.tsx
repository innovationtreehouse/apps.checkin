"use client";

import { Button, Group, Modal, Text, Textarea } from '@mantine/core';

export type StatusAction = "deny" | "restore" | "revoke";
export type PendingStatusAction = { householdId: number; action: StatusAction };

const COPY: Record<StatusAction, { title: string; body: string; confirm: string; color?: string; placeholder: string }> = {
  deny: {
    title: "Deny Membership",
    body: "Deny membership for this household? Every household member will be unable to log in.",
    confirm: "Deny Membership",
    color: "red",
    placeholder: "Why is this household being denied?",
  },
  restore: {
    title: "Restore Access",
    body: "Restore this household? Its household members can log in again, with no membership.",
    confirm: "Restore Access",
    placeholder: "Why is this household being restored?",
  },
  revoke: {
    title: "Revoke Membership",
    body: "Revoke this household's membership? Its household members lose Treehouse Member privileges.",
    confirm: "Revoke Membership",
    color: "red",
    placeholder: "Why is this membership being revoked?",
  },
};

export function StatusReasonModal({ pending, onClose, reason, setReason, onConfirm }: {
  pending: PendingStatusAction | null;
  onClose: () => void;
  reason: string;
  setReason: (reason: string) => void;
  onConfirm: () => void;
}) {
  const copy = pending && COPY[pending.action];
  return (
    <Modal
      opened={pending !== null}
      onClose={onClose}
      title={copy && <Text span fw={700} fz="lg">{copy.title}</Text>}
      centered
    >
      {copy && <Text mb="sm">{copy.body}</Text>}
      <Textarea
        value={reason}
        onChange={(e) => setReason(e.currentTarget.value)}
        label="Reason"
        placeholder={copy?.placeholder}
        autosize
        minRows={3}
        mb="lg"
        required
      />
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>Cancel</Button>
        <Button color={copy?.color} onClick={onConfirm} disabled={!reason.trim()}>{copy?.confirm}</Button>
      </Group>
    </Modal>
  );
}
