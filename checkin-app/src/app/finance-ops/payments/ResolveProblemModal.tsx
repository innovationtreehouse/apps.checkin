"use client";

import { Button, Group, Modal, Text, Textarea } from '@mantine/core';
import { kindTitle } from './payments';

export function ResolveProblemModal({ opened, onClose, problemKind, note, onNoteChange, onConfirm }: {
  opened: boolean;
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
      title={<Text span fw={700} fz="lg">Resolve Payment Problem</Text>}
      centered
    >
      <Text mb="sm">
        Mark this problem{problemKind && <> (<b>{kindTitle(problemKind)}</b>)</>} as resolved. Add a note
        describing what was done.
      </Text>
      <Textarea
        value={note}
        onChange={(e) => onNoteChange(e.currentTarget.value)}
        placeholder="What did you do to resolve this? (optional)"
        autosize
        minRows={3}
        mb="lg"
      />
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>Cancel</Button>
        <Button onClick={onConfirm}>Resolve</Button>
      </Group>
    </Modal>
  );
}
