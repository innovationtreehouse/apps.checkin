"use client";

import { Button, Group, Modal, Stack, Text, TextInput } from "@mantine/core";

export function AddContactModal({ opened, onClose, onSubmit, name, setName, email, setEmail, fieldErrors, setFieldErrors, saving }: {
  opened: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  name: string;
  setName: (value: string) => void;
  email: string;
  setEmail: (value: string) => void;
  fieldErrors: { email?: string };
  setFieldErrors: (errors: { email?: string }) => void;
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
        </Stack>
        <Group justify="flex-end" mt="lg">
          <Button type="button" variant="default" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving} loading={saving}>Add</Button>
        </Group>
      </form>
    </Modal>
  );
}
