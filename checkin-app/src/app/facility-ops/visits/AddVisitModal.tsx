"use client";

import type { RefObject } from 'react';
import { Button, Group, Modal, Select, Stack, Text, TextInput } from '@mantine/core';
import { LoadError } from '@checkin/component-ui';
import type { AddErrors } from './visits';

type AddForm = { personId: string; arrivedAt: string; departedAt: string };

export function AddVisitModal({
  opened, onClose, addForm, setAddForm, addErrors, setAddErrors,
  personRef, arrivedRef, departedRef, people, personRefusal, peopleError, reloadPeople, adding, onAdd,
}: {
  opened: boolean;
  onClose: () => void;
  addForm: AddForm;
  setAddForm: (form: AddForm) => void;
  addErrors: AddErrors;
  setAddErrors: (errors: AddErrors) => void;
  personRef: RefObject<HTMLInputElement | null>;
  arrivedRef: RefObject<HTMLInputElement | null>;
  departedRef: RefObject<HTMLInputElement | null>;
  people: { id: number; name: string | null; email: string }[];
  personRefusal: string | undefined;
  peopleError: string | null;
  reloadPeople: () => void;
  adding: boolean;
  onAdd: () => void;
}) {
  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={<Text span fw={700} fz="lg">Add Past Visit</Text>}
      centered
    >
      <Stack>
        <Text size="sm" c="dimmed">
          For a walk-in whose visit was never recorded. Closed visits only —
          live presence comes from the kiosk. This is logged to the audit trail.
        </Text>
        {peopleError && <LoadError what="the people list" message={peopleError} onRetry={reloadPeople} />}
        <Select
          label="Person"
          searchable
          data={people.map((p) => ({ value: String(p.id), label: p.name || p.email }))}
          ref={personRef}
          value={addForm.personId || null}
          error={addErrors.personId ?? personRefusal}
          onChange={(v) => { setAddForm({ ...addForm, personId: v ?? '' }); setAddErrors({ ...addErrors, personId: undefined }); }}
        />
        <TextInput
          ref={arrivedRef}
          type="datetime-local"
          label="Arrived"
          value={addForm.arrivedAt}
          error={addErrors.arrivedAt}
          onChange={(e) => { setAddForm({ ...addForm, arrivedAt: e.currentTarget.value }); setAddErrors({ ...addErrors, arrivedAt: undefined, departedAt: undefined }); }}
        />
        <TextInput
          ref={departedRef}
          type="datetime-local"
          label="Departed"
          value={addForm.departedAt}
          error={addErrors.departedAt}
          onChange={(e) => { setAddForm({ ...addForm, departedAt: e.currentTarget.value }); setAddErrors({ ...addErrors, departedAt: undefined }); }}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>Cancel</Button>
          <Button onClick={onAdd} loading={adding} disabled={!!personRefusal}>Add Visit</Button>
        </Group>
      </Stack>
    </Modal>
  );
}
