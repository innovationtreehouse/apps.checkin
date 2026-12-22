"use client";

import { Button, Group, Modal, Text, Textarea } from '@mantine/core';
import { kindTitle } from './payments';

/** `disputeWon`: the Board records a chargeback as won, which needs a note and clears the order's reversal. */
export function ResolveProblemModal({ opened, onClose, problemKind, note, onNoteChange, onConfirm, disputeWon = false }: {
  opened: boolean;
  disputeWon?: boolean;
  onClose: () => void;
  problemKind: string | undefined;
  note: string;
  onNoteChange: (note: string) => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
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
          doesn&apos;t refund or change the payment, so only mark it once you&apos;ve dealt with it.
        </Text>
      )}
      <Textarea
        value={note}
        onChange={(e) => onNoteChange(e.currentTarget.value)}
        placeholder={disputeWon ? 'How do you know the dispute was won? (required)' : 'What did you do? (optional)'}
        autosize
        minRows={3}
        mb="lg"
      />
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>Cancel</Button>
        <Button onClick={onConfirm} disabled={disputeWon && note.trim() === ''}>{disputeWon ? 'Record dispute won' : 'Mark as handled'}</Button>
      </Group>
    </Modal>
  );
}
