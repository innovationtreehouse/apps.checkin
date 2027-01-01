import { Alert, Button, Card, Group, List, Text, TextInput, Title } from "@mantine/core";
import { formatDateOnly } from "@/lib/time";
import { householdLabel } from "@/lib/household/label";
import { isLead, type BgNotice, type PersonMergeView } from "./mergeView";

/** Which household the person ends up in, the one they leave, and whether they stop leading it. */
function HouseholdOutcome({ keep, merge }: { keep: PersonMergeView; merge: PersonMergeView }) {
  if (!keep.household) return null;
  const ends = <strong>{householdLabel(keep.household)}</strong>;
  if (!merge.household || merge.household.id === keep.household.id) {
    return <List.Item>This person stays in {ends}.{isLead(merge) && !isLead(keep) && " They will no longer be its lead, because the kept record isn't one."}</List.Item>;
  }
  return (
    <List.Item>
      This person ends up in {ends} and leaves <strong>{householdLabel(merge.household)}</strong>{isLead(merge) && ", which they will no longer lead"}.
    </List.Item>
  );
}

export function MergePreview({ mergeParticipant, keepParticipant, bgNotice, emailChangeReason, setEmailChangeReason, merging, onCancel, onConfirm }: {
  mergeParticipant: PersonMergeView;
  keepParticipant: PersonMergeView;
  bgNotice: BgNotice | null;
  emailChangeReason: string;
  setEmailChangeReason: (v: string) => void;
  merging: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Card withBorder radius="md" padding="lg" style={{ borderColor: "var(--mantine-color-yellow-6)" }}>
      <Title order={2} c="yellow.7">Preview &amp; Confirm Merge</Title>
      <Text my="sm"><strong>This action is extremely difficult to undo.</strong> Please review the changes below.</Text>

      <List spacing="xs" my="lg">
        <List.Item><strong>{mergeParticipant.name || mergeParticipant.email || `ID ${mergeParticipant.id}`}</strong> will be deleted, and an archive of the record will name the kept participant.</List.Item>
        <HouseholdOutcome keep={keepParticipant} merge={mergeParticipant} />
        <List.Item>All visits, program enrollments, and RSVPs will be transferred to <strong>{keepParticipant.name || keepParticipant.email || `ID ${keepParticipant.id}`}</strong>. Membership payments stay with their application: the merged participant&apos;s own application moves with them, and a household&apos;s application stays with that household.</List.Item>
        <List.Item>Missing personal info on the kept participant will be filled in from the merged participant.</List.Item>
        <List.Item>Raw badge scans will move to the kept participant.</List.Item>
      </List>

      {bgNotice && (
        <Alert color="yellow" variant="light" mb="md" title="Background-check date will change">
          <strong>{keepParticipant.name || keepParticipant.email || `ID ${keepParticipant.id}`}</strong> will
          end up with the background-check date {formatDateOnly(bgNotice.date)}, carried over
          from <strong>{mergeParticipant.name || mergeParticipant.email || `ID ${mergeParticipant.id}`}</strong>.
        </Alert>
      )}

      <TextInput
        mb="md"
        label="Reason for the sign-in email change"
        description="A board member must give one when the merge changes the sign-in of someone in a position of trust: the merged-away person holds one, or the kept person holds one and takes the other's email or linked sign-in account."
        value={emailChangeReason}
        onChange={(e) => setEmailChangeReason(e.currentTarget.value)}
      />

      <Group justify="flex-end">
        <Button variant="default" onClick={onCancel} disabled={merging}>Cancel</Button>
        <Button color="red" onClick={onConfirm} disabled={merging} loading={merging}>Confirm Merge &amp; Delete</Button>
      </Group>
    </Card>
  );
}
