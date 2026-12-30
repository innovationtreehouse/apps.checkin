"use client";

import { Button, Group, Switch, TextInput } from '@mantine/core';

export function VisitsToolbar({ searchTerm, setSearchTerm, from, setFrom, to, setTo, closedOut, setClosedOut, showRemoved, setShowRemoved, onAdd }: {
  searchTerm: string;
  setSearchTerm: (value: string) => void;
  from: string;
  setFrom: (day: string) => void;
  to: string;
  setTo: (day: string) => void;
  closedOut: boolean;
  setClosedOut: (closedOut: boolean) => void;
  showRemoved: boolean;
  setShowRemoved: (showRemoved: boolean) => void;
  onAdd: () => void;
}) {
  return (
    <Group justify="space-between" align="flex-end">
      <TextInput
        placeholder="Filter by name, email, event, or ID..."
        aria-label="Search visits"
        maxLength={200}
        style={{ flex: 1, minWidth: 200 }}
        value={searchTerm}
        onChange={(e) => setSearchTerm(e.currentTarget.value)}
      />
      <TextInput type="date" label="From" value={from} onChange={(e) => setFrom(e.currentTarget.value)} />
      <TextInput type="date" label="To" value={to} onChange={(e) => setTo(e.currentTarget.value)} />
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
