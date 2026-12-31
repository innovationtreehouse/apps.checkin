"use client";

import { Button, Checkbox, Group, Modal, Stack, Text, TextInput } from "@mantine/core";
import { SameNameWarning } from "@checkin/component-ui";

type FieldErrors = { email?: string; dob?: string };

export function AddContactModal({ opened, onClose, onSubmit, sameName, onAddAnyway, name, setName, email, setEmail, dob, setDob, over25, setOver25, adultToCome, setAdultToCome, fieldErrors, setFieldErrors, saving }: {
  opened: boolean;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
  /** Who on file has the typed name, once the server has refused it. */
  sameName: string | null;
  onAddAnyway: () => void;
  name: string;
  setName: (value: string) => void;
  email: string;
  setEmail: (value: string) => void;
  dob: string;
  setDob: (value: string) => void;
  over25: boolean;
  setOver25: (value: boolean) => void;
  adultToCome: boolean;
  setAdultToCome: (value: boolean) => void;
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
            inputMode="email"
            label="Email"
            required
            value={email}
            error={fieldErrors.email}
            onChange={(e) => { const value = e.currentTarget.value.trim(); setEmail(value); setFieldErrors({}); }}
          />
          <Checkbox
            label="Over 25"
            checked={over25}
            onChange={(e) => { const checked = e.currentTarget.checked; setOver25(checked); if (checked) { setDob(""); setAdultToCome(false); } setFieldErrors({}); }}
          />
          <Checkbox
            label="Adult, exact age to come"
            description="They give it at their next sign-in, before they can use the app."
            checked={adultToCome}
            onChange={(e) => { const checked = e.currentTarget.checked; setAdultToCome(checked); if (checked) { setDob(""); setOver25(false); } setFieldErrors({}); }}
          />
          {!over25 && !adultToCome && (
            <TextInput
              type="date"
              label="Date of birth"
              required
              value={dob}
              error={fieldErrors.dob}
              onChange={(e) => { const value = e.currentTarget.value; setDob(value); setFieldErrors({}); }}
            />
          )}
          {sameName && <SameNameWarning message={sameName} onAddAnyway={onAddAnyway} busy={saving} />}
        </Stack>
        <Group justify="flex-end" mt="lg">
          <Button type="button" variant="default" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving} loading={saving}>Add</Button>
        </Group>
      </form>
    </Modal>
  );
}
