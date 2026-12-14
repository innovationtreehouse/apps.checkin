"use client";

import { Button, Group, Modal, Text, Textarea } from '@mantine/core';
import { YearMismatchWarning, yearMismatchUnacknowledged } from '@/app/membership-ops/applications/CertifyDialog';
import { EFFECT_VERB, type PendingGrant } from './households';

const modalBody = ({ effect, year }: PendingGrant) =>
  effect === "grant"
    ? `Mark this household's application as paid for ${year.label} without a Shopify payment. The membership becomes active once its background check clears.`
    : `Open ${effect === "openRenewal" ? "a renewal" : "a joining application"} for the family to complete. No payment is recorded; grant ${year.label} once it reaches payment.`;

export function GrantModal({ opened, onClose, pendingGrant, reason, setReason, acknowledged, onAcknowledge, onConfirm }: {
  opened: boolean;
  onClose: () => void;
  pendingGrant: PendingGrant | null;
  reason: string;
  setReason: (reason: string) => void;
  acknowledged: boolean;
  onAcknowledge: (acknowledged: boolean) => void;
  onConfirm: () => void;
}) {
  const appliedFor = pendingGrant?.effect === "grant" ? pendingGrant.appliedFor ?? null : null;
  const paidFor = pendingGrant?.year.year ?? null;
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={pendingGrant && <Text span fw={700} fz="lg">{EFFECT_VERB[pendingGrant.effect]} {pendingGrant.year.label}</Text>}
      centered
    >
      {pendingGrant && <Text mb="sm">{modalBody(pendingGrant)}</Text>}
      <YearMismatchWarning appliedFor={appliedFor} paidFor={paidFor} acknowledged={acknowledged} onAcknowledge={onAcknowledge} />
      <Textarea
        value={reason}
        onChange={(e) => setReason(e.currentTarget.value)}
        label="Reason"
        placeholder={pendingGrant?.effect === "grant" ? "Why is this being granted?" : "Why is this being opened?"}
        autosize
        minRows={3}
        mb="lg"
        required
      />
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>Cancel</Button>
        <Button onClick={onConfirm} disabled={!reason.trim() || yearMismatchUnacknowledged(appliedFor, paidFor, acknowledged)}>{pendingGrant ? EFFECT_VERB[pendingGrant.effect] : "Grant"}</Button>
      </Group>
    </Modal>
  );
}
