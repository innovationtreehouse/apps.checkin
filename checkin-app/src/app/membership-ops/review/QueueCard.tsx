"use client";

import { Alert, Button, Card, Checkbox, Group, Radio, Stack, Text, Textarea } from "@mantine/core";
import { type AlertTone } from "@/components/admin/AlertBanner";
import { applicantLabel, decisionsSoFar, type QueueItem } from "./reviewQueue";

export function QueueCard({
  item, busyId, pickedSubject, chosenSubject, volunteer, note, message,
  onPick, onVolunteer, onNote, onApprove, onReject, onDismiss,
}: {
  item: QueueItem;
  busyId: number | null;
  pickedSubject: number | undefined;
  chosenSubject: number | null;
  volunteer: boolean;
  note: string | undefined;
  message: { text: string; tone: AlertTone } | undefined;
  onPick: (personId: number) => void;
  onVolunteer: (checked: boolean) => void;
  onNote: (value: string) => void;
  onApprove: () => void;
  onReject: () => void;
  onDismiss: () => void;
}) {
  const subject = item.subjectPerson;
  const requested = item.requestedForHousehold;
  const leads = requested?.householdMembers ?? [];
  return (
    <Card withBorder radius="md" padding="lg">
      <Text fw={700} fz="lg">{applicantLabel(item)}</Text>
      <Text size="sm" c="dimmed" mt={4}>
        {subject
          ? `Background check for ${subject.name || `Person #${subject.id}`} · ${subject.household?.name ? `Household: ${subject.household.name}` : "No household on file"}`
          : leads.length > 0
            ? leads.map((p) => `${p.name || "—"}${p.email ? ` <${p.email}>` : ""}`).join(", ")
            : "No household lead on file."}
      </Text>
      <Text size="xs" c="dimmed" mt={4}>{decisionsSoFar(item)} of 2 decisions so far.</Text>

      {/* Whose report did you read? A review a household asked for names nobody
          until its first decision, approve or reject; the server refuses one
          without a name. Once named, a later reviewer decides on that person. */}
      {!subject && (
        <Stack gap={4} mt="md">
          {leads.length === 0 ? (
            <Text size="sm" c="dimmed">No household leads on file — this review cannot be decided.</Text>
          ) : (
            <Radio.Group
              label="Whose check did you review?"
              description="One adult. A second adult's own check is tracked separately."
              value={String(pickedSubject ?? "")}
              onChange={(v) => onPick(Number(v))}
            >
              <Stack gap={4} mt={4}>
                {leads.map((p) => (
                  <Radio key={p.id} value={String(p.id)} label={p.name || p.email || `Person #${p.id}`} />
                ))}
              </Stack>
            </Radio.Group>
          )}
        </Stack>
      )}

      {/* The volunteer-only mark is offered only on a review of one of the requesting household's leads. */}
      {requested && (!subject || leads.some((p) => p.id === subject.id)) && (
        <Checkbox
          my="md"
          checked={volunteer}
          onChange={(e) => onVolunteer(e.currentTarget.checked)}
          label="This is a volunteer only family (no students)"
        />
      )}

      <Textarea
        mt="md"
        label="Notes"
        placeholder="Optional for approval, required for rejection"
        value={note ?? ""}
        onChange={(e) => onNote(e.currentTarget.value)}
        autosize
        minRows={2}
      />

      <Group gap="sm" wrap="wrap" mt="md">
        <Button
          disabled={busyId === item.id || (!subject && chosenSubject === null)}
          loading={busyId === item.id}
          onClick={onApprove}
        >
          Attest — approve this person
        </Button>
        <Button color="red" variant="light" disabled={busyId === item.id || !note?.trim() || chosenSubject === null} onClick={onReject}>
          Reject
        </Button>
        {decisionsSoFar(item) === 0 && (
          <Button variant="subtle" disabled={busyId === item.id} onClick={onDismiss}>
            Dismiss: opened by mistake
          </Button>
        )}
      </Group>

      {message && (
        <Alert color={message.tone === "success" ? "treehouseGreen" : "red"} variant="light" mt="md">
          {message.text}
        </Alert>
      )}
    </Card>
  );
}
