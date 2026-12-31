"use client";

import type { Dispatch, SetStateAction } from "react";
import { Button, Group, Modal, Paper, Radio, Stack, Switch, Text, Textarea, TextInput } from "@mantine/core";
import { AGE_GROUP_CHOICES, AGE_GROUP_DESCRIPTION, type EditForm, type PersonRow } from "./participants";

const OVER_25_LABEL = "Adult (25 or older)";
const OVER_25_DESCRIPTION = "Set this when there's no date of birth on file so the person shows as 'Adult' instead of 'Age Unavailable'.";
const OVER_25 = "OVER_25";

export function EditPersonModal({
  opened, onClose, person, form, setForm, emailError, phoneError, isBoard, isSysAdminOrBoard, saving, onSubmit,
  openingAgreement, onOpenAgreement, onEditHousehold, onMoveHousehold,
}: {
  opened: boolean;
  onClose: () => void;
  person: PersonRow | null;
  form: EditForm;
  setForm: Dispatch<SetStateAction<EditForm>>;
  emailError?: string;
  phoneError?: string;
  /** Only the Board changes an email or records an age group. */
  isBoard: boolean;
  isSysAdminOrBoard: boolean;
  saving: boolean;
  onSubmit: (e: React.FormEvent) => void;
  openingAgreement: boolean;
  onOpenAgreement: () => void;
  onEditHousehold: (householdId: number) => void;
  onMoveHousehold: () => void;
}) {
  const emailChanged = !!person
    && form.email.trim().toLowerCase() !== (person.email ?? "").trim().toLowerCase();

  return (
    <Modal opened={opened} onClose={onClose} title={<Text span fw={700} fz="lg">Edit Person</Text>} size="lg">
      <form onSubmit={onSubmit}>
        <Stack>
          {/* Read e.currentTarget.value synchronously into a local before the setState
              updater -- React nulls a synthetic event's currentTarget once its dispatch
              cycle ends, and the updater callback runs later (next render phase), not at
              call time. Reading it lazily inside the updater intermittently crashed with
              "Cannot read properties of null (reading 'value')". */}
          <TextInput label="Name" description="Printed on name badges exactly as typed — please double-check the spelling." required value={form.name} onChange={(e) => { const value = e.currentTarget.value; setForm(f => ({ ...f, name: value })); }} />
          <TextInput type="email" label="Email Address" disabled={!isBoard} description={isBoard ? undefined : "Only a board member can change a person's email."} value={form.email} error={emailError} onChange={(e) => { const value = e.currentTarget.value; setForm(f => ({ ...f, email: value })); }} />
          {emailChanged && (
            <Textarea
              label="Reason for the email change"
              description="Recorded in the audit log. Changing the email signs this person out of Google; only the new address can sign in as them."
              required
              autosize
              minRows={2}
              value={form.emailChangeReason}
              onChange={(e) => { const value = e.currentTarget.value; setForm(f => ({ ...f, emailChangeReason: value })); }}
            />
          )}
          <TextInput type="tel" label="Phone Number" value={form.phone} error={phoneError} onChange={(e) => { const value = e.currentTarget.value; setForm(f => ({ ...f, phone: value })); }} placeholder="(555) 123-4567" />
          {person?.dateOfBirth ? (
            <Text size="sm" c="dimmed">Age is derived from date of birth on file; the adult declaration doesn&apos;t apply.</Text>
          ) : isBoard && person?.isDeclaredAdult ? (
            <Text size="sm" c="dimmed">Age on file: {OVER_25_LABEL}.</Text>
          ) : isBoard ? (
            <Radio.Group
              label="Age"
              value={form.isDeclaredAdult ? OVER_25 : form.ageToCome}
              onChange={(value) => setForm(f => ({
                ...f,
                isDeclaredAdult: value === OVER_25,
                ageToCome: AGE_GROUP_CHOICES.find(({ group }) => group === value)?.group ?? null,
              }))}
            >
              <Stack gap="xs" mt="xs">
                <Radio value={OVER_25} label={OVER_25_LABEL} description={OVER_25_DESCRIPTION} />
                {AGE_GROUP_CHOICES.map(({ group, label }) => (
                  <Radio key={group} value={group} label={label} description={AGE_GROUP_DESCRIPTION} />
                ))}
              </Stack>
            </Radio.Group>
          ) : (
            <Switch
              label={OVER_25_LABEL}
              description={OVER_25_DESCRIPTION}
              checked={form.isDeclaredAdult}
              onChange={(e) => { const checked = e.currentTarget.checked; setForm(f => ({ ...f, isDeclaredAdult: checked })); }}
            />
          )}
          {isSysAdminOrBoard && (
            <Group>
              <Button type="button" size="xs" variant="light" loading={openingAgreement} disabled={openingAgreement} onClick={onOpenAgreement}>
                Open individual agreement
              </Button>
            </Group>
          )}
          {person?.household && (
            <div>
              <Text fw={500} size="sm" mb={4}>Household</Text>
              <Paper withBorder radius="md" p="sm">
                <Group justify="space-between" wrap="wrap">
                  <Text size="sm">{person.household.name}</Text>
                  <Group gap="xs">
                    <Button size="xs" fz={15} variant="light" onClick={() => onEditHousehold(person.household!.id)}>Edit Household Info</Button>
                    <Button size="xs" fz={15} variant="default" onClick={onMoveHousehold}>Move to Another Household</Button>
                  </Group>
                </Group>
              </Paper>
            </div>
          )}
        </Stack>
        <Group justify="flex-end" mt="xl">
          <Button type="button" variant="default" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving} loading={saving}>Save Details</Button>
        </Group>
      </form>
    </Modal>
  );
}
