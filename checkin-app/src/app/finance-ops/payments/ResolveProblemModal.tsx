"use client";

import { Button, Group, Modal, Text, Textarea } from '@mantine/core';
import { kindTitle, type PaymentException } from './payments';

/** Both forms need a note. `disputeWon`: the Board records a chargeback as won, which clears the order's reversal. */
export function ResolveProblemModal({ opened, onClose, problemKind, note, onNoteChange, onConfirm, saving, disputeWon = false }: {
  opened: boolean;
  disputeWon?: boolean;
  onClose: () => void;
  problemKind: PaymentException['kind'] | undefined;
  note: string;
  onNoteChange: (note: string) => void;
  onConfirm: () => void;
  /** The save is in flight: the dialog neither closes nor sends again. */
  saving: boolean;
}) {
  const close = () => { if (!saving) onClose(); };
  return (
    <Modal
      opened={opened}
      onClose={close}
      title={<Text span fw={700} fz="lg">{disputeWon ? 'Record Dispute Won' : 'Mark as Handled'}</Text>}
      centered
    >
      {disputeWon ? (
        <Text mb="sm">
          Record that the bank decided this dispute in our favour and the money stayed with us. The order stops
          counting as reversed, and an application paid on it goes on as if it had never been disputed. Say how
          you know the dispute was won.
        </Text>
      ) : (
        <Text mb="sm">
          This takes the problem{problemKind && <> (<b>{kindTitle(problemKind)}</b>)</>} off the list. It
          doesn&apos;t refund or change the payment, so only mark it once you&apos;ve dealt with it. Say what
          was done about it, for example &quot;refunded in the store&quot;.
        </Text>
      )}
      <Textarea
        label={disputeWon ? 'How do you know the dispute was won?' : 'What was done about it?'}
        required
        value={note}
        onChange={(e) => onNoteChange(e.currentTarget.value)}
        autosize
        minRows={3}
        mb="lg"
      />
      <Group justify="flex-end">
        <Button variant="default" disabled={saving} onClick={close}>Cancel</Button>
        <Button onClick={onConfirm} loading={saving} disabled={note.trim() === ''}>{disputeWon ? 'Record dispute won' : 'Mark as handled'}</Button>
      </Group>
    </Modal>
  );
}
