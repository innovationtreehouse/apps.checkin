"use client";

import { Button, Checkbox, Group, Modal, Stack, Text, TextInput } from "@mantine/core";

type FieldErrors = { email?: string; dob?: string };

export function AddContactModal({ opened, onClose, onSubmit, name, setName, email, setEmail, dob, setDob, over25, setOver25, fieldErrors, setFieldErrors, saving }: {
  opened: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  name: string;
  setName: (value: string) => void;
  email: string;
  setEmail: (value: string) => void;
  dob: string;
  setDob: (value: string) => void;
  over25: boolean;
  setOver25: (value: boolean) => void;
  fieldErrors: FieldErrors;
  setFieldErrors: (errors: FieldErrors) => void;
  saving: boolean;
}) {
  return (
    <Modal opened={opened} onClose={onClose} title={<Text span fw={700} fz="lg">Add Contact</Text>}>
      <form onSubmit={onSubmit}>
        <Stack>
          <TextInput
            label="Name"
            description="Printed on name badges exactly as typed — please double-check the spelling."
            required
            value={name}
            onChange={(e) => { const value = e.currentTarget.value; setName(value); }}
          />
          <TextInput
            type="email"
            label="Email"
            required
            value={email}
            error={fieldErrors.email}
            onChange={(e) => { const value = e.currentTarget.value; setEmail(value); setFieldErrors({}); }}
          />
          <Checkbox
            label="Over 25"
            checked={over25}
            onChange={(e) => { const checked = e.currentTarget.checked; setOver25(checked); if (checked) setDob(""); setFieldErrors({}); }}
          />
          {!over25 && (
            <TextInput
              type="date"
              label="Date of birth"
              required
              value={dob}
              error={fieldErrors.dob}
              onChange={(e) => { const value = e.currentTarget.value; setDob(value); setFieldErrors({}); }}
            />
          )}
        </Stack>
        <Group justify="flex-end" mt="lg">
          <Button type="button" variant="default" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving} loading={saving}>Add</Button>
        </Group>
      </form>
    </Modal>
  );
}
