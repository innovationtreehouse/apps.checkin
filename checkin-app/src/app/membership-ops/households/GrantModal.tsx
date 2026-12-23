"use client";

import { Button, Group, Modal, Text, Textarea } from '@mantine/core';
import { YearMismatchWarning, yearMismatchUnacknowledged } from '@/app/membership-ops/applications/CertifyDialog';
import { useOrgTime } from '@/components/TimezoneProvider';
import { EFFECT_VERB, type GrantEffect, type PendingGrant } from './households';

const REASON_PROMPT: Record<GrantEffect, string> = {
  grant: "Why is this being granted?",
  reactivate: "Why is this being reactivated?",
  openRenewal: "Why is this being opened?",
  openApplication: "Why is this being opened?",
};

const modalBody = ({ effect, year }: PendingGrant) =>
  effect === "reactivate" ? `Make this household active again now. It already paid for ${year.label} and its background check still stands, so there is no new application and no payment.` :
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
  const { formatDate } = useOrgTime();
  const lastRevoke = pendingGrant?.effect === "reactivate" ? pendingGrant.lastRevoke : null;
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
      {lastRevoke && (
        <Text mb="sm">
          Revoked {formatDate(lastRevoke.at)}{lastRevoke.by && ` by ${lastRevoke.by}`}. Reason: {lastRevoke.reason ?? "none recorded"}
        </Text>
      )}
      <YearMismatchWarning appliedFor={appliedFor} paidFor={paidFor} acknowledged={acknowledged} onAcknowledge={onAcknowledge} />
      <Textarea
        value={reason}
        onChange={(e) => setReason(e.currentTarget.value)}
        label="Reason"
        placeholder={REASON_PROMPT[pendingGrant?.effect ?? "openApplication"]}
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
