"use client";

import { Alert, Button, Group, Modal, Paper, Text } from "@mantine/core";
import { EntityPicker } from "@/components/admin/EntityPicker";
import { api } from "@/lib/api";
import type { HouseholdRef, PersonRow } from "./participants";
import { householdLabel } from "@/lib/household/label";

export function AssignHouseholdModal({
  opened, onClose, participant, householdId, setHouseholdId, householdSearch, setHouseholdSearch,
  showingConfirm, setShowingConfirm, assigning, onSubmit,
}: {
  opened: boolean;
  onClose: () => void;
  participant: PersonRow | null;
  householdId: string;
  setHouseholdId: (id: string) => void;
  householdSearch: string;
  setHouseholdSearch: (label: string) => void;
  showingConfirm: boolean;
  setShowingConfirm: (showing: boolean) => void;
  assigning: boolean;
  onSubmit: (e: React.FormEvent) => void;
}) {
  const canSubmitAssign = !participant?.household || (participant.household.householdMembers.length > 1);
  const canChangeHousehold = participant?.household && participant.household.householdMembers.length === 1 && householdId;

  return (
    <Modal opened={opened} onClose={onClose} title={<Text span fw={700} fz="lg">Assign Household to {participant?.name}</Text>} size="lg">
      {participant?.household && (
        <Paper withBorder radius="md" p="md" mb="md">
          <Text size="sm" fw={600} c="dimmed" mb="xs">Current Household: {participant.household.name}</Text>
          <Text size="sm">
            Members: {participant.household.householdMembers
              .filter((p) => p.id !== participant.id)
              .map((p) => p.name || p.email)
              .join(', ') || 'No other household members'}
          </Text>
        </Paper>
      )}

      {showingConfirm ? (
        <Alert color="red" title="Are you sure?">
          <Text size="sm" mb="md">
            This will remove <strong>{participant?.name}</strong> from their current family
            household and start a brand new household for them alone.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setShowingConfirm(false)}>Go Back</Button>
            <Button color="red" onClick={onSubmit} loading={assigning}>Yes, Proceed</Button>
          </Group>
        </Alert>
      ) : (
        <form onSubmit={onSubmit}>
          <EntityPicker<HouseholdRef>
            label="Search for Existing Household"
            description="If left blank, a new household will be created."
            placeholder="Search households..."
            selectedId={householdId || null}
            selectedLabel={householdSearch}
            search={(q) => api<{ households?: HouseholdRef[] }>(`/api/membership-ops/households?q=${encodeURIComponent(q)}`)
              .then((data) => data.households ?? [], () => [])}
            getOptionLabel={(h) => householdLabel(h)}
            getOptionDescription={(h) => h.householdMembers.map((p) => p.name || p.email || 'Unnamed').join(', ') || 'Empty'}
            onSelect={(h) => { setHouseholdId(h.id.toString()); setHouseholdSearch(householdLabel(h)); }}
            onClear={() => { setHouseholdId(""); setHouseholdSearch(""); }}
          />
          <Group justify="flex-end" mt="lg">
            <Button type="button" variant="default" onClick={onClose} disabled={assigning}>Cancel</Button>
            {canSubmitAssign && (
              <Button type="submit" disabled={assigning} loading={assigning}>
                {householdId ? "Add to Household" : (participant?.household ? "Pull from household and start a new one" : "Create New Household")}
              </Button>
            )}
            {canChangeHousehold && (
              <Button type="submit" disabled={assigning} loading={assigning}>Change Household</Button>
            )}
          </Group>
        </form>
      )}
    </Modal>
  );
}
