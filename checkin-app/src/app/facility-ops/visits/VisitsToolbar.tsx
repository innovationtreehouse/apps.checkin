"use client";

import { Button, Group, Switch, TextInput } from '@mantine/core';

export function VisitsToolbar({ searchTerm, setSearchTerm, closedOut, setClosedOut, showRemoved, setShowRemoved, onAdd }: {
  searchTerm: string;
  setSearchTerm: (value: string) => void;
  closedOut: boolean;
  setClosedOut: (closedOut: boolean) => void;
  showRemoved: boolean;
  setShowRemoved: (showRemoved: boolean) => void;
  onAdd: () => void;
}) {
  return (
    <Group justify="space-between">
      <TextInput
        placeholder="Filter by name, email, event, or ID..."
        style={{ flex: 1, minWidth: 200 }}
        value={searchTerm}
        onChange={(e) => setSearchTerm(e.currentTarget.value)}
      />
      <Switch
        label="Closed out by a close"
        checked={closedOut}
        onChange={(e) => setClosedOut(e.currentTarget.checked)}
      />
      <Switch
        label="Show removed"
        checked={showRemoved}
        disabled={closedOut}
        onChange={(e) => setShowRemoved(e.currentTarget.checked)}
      />
      <Button size="xs" fz={15} onClick={onAdd}>Add Visit</Button>
    </Group>
  );
}
