"use client";

import { Badge, Checkbox, Group, Text, TextInput } from "@mantine/core";
import { DataTable, type DataTableColumn, type DataTableProps } from "@/components/admin/DataTable";
import { isLiveKeyholder } from "@/lib/visit/filters";
import type { OrgMembershipStatus } from "@/generated/prisma/client";

export type ParticipantRow = {
  id: number;
  name: string | null;
  nickname: string | null;
  email: string | null;
  isMember?: boolean;
  isSysadmin?: boolean;
  isBoardMember?: boolean;
  isKeyholder?: boolean;
  household?: { orgMembership?: { status: OrgMembershipStatus } | null } | null;
};

type Props = {
  rows: ParticipantRow[];
  loading: boolean;
  error: DataTableProps<ParticipantRow>['error'];
  emptyMessage: string;
  selectedIds: ReadonlySet<number>;
  allSelected: boolean;
  onToggle: (id: number) => void;
  onToggleAll: () => void;
  canEditNickname: boolean;
  nicknameDrafts: Record<number, string>;
  onEditNickname: (id: number, value: string) => void;
  onCommitNickname: (id: number, value: string) => void;
  printedName: (p: ParticipantRow) => string;
  printedYears: ReadonlyMap<number, string | null>;
};

export function ParticipantTable({
  rows,
  loading,
  error,
  emptyMessage,
  selectedIds,
  allSelected,
  onToggle,
  onToggleAll,
  canEditNickname,
  nicknameDrafts,
  onEditNickname,
  onCommitNickname,
  printedName,
  printedYears,
}: Props) {
  const columns: DataTableColumn<ParticipantRow>[] = [
    {
      header: (
        <Checkbox
          radius={2}
          checked={allSelected}
          onChange={onToggleAll}
          aria-label="Select all"
        />
      ),
      render: (p) => (
        <Checkbox
          radius={2}
          checked={selectedIds.has(p.id)}
          onChange={() => onToggle(p.id)}
          aria-label={`Select ${p.name ?? p.id}`}
        />
      ),
    },
    { header: 'ID', render: (p) => <Text span c="dimmed">#{p.id}</Text>, sortBy: (p) => p.id },
    {
      header: 'Name',
      render: (p) => <Text fw={600}>{p.name || 'N/A'}</Text>,
      sortBy: (p) => p.name,
    },
    ...(canEditNickname ? [{
      header: 'Nickname',
      render: (p: ParticipantRow) => (
        <TextInput
          size="xs"
          w={130}
          placeholder="Goes by…"
          aria-label={`Nickname for ${p.name ?? `#${p.id}`}`}
          value={nicknameDrafts[p.id] ?? p.nickname ?? ''}
          onChange={(e) => onEditNickname(p.id, e.currentTarget.value)}
          onBlur={(e) => onCommitNickname(p.id, e.currentTarget.value)}
        />
      ),
      sortBy: (p: ParticipantRow) => p.nickname || null,
    }] : []),
    {
      header: 'Printed Name',
      render: (p) => <Text>{printedName(p)}</Text>,
      sortBy: printedName,
    },
    {
      header: 'Membership',
      render: (p) => (p.isMember ? <Text c="green">Active</Text> : <Text c="red">Inactive</Text>),
      sortBy: (p) => (p.isMember ? 'Active' : 'Inactive'),
    },
    {
      // Blank here means blank on the badge — the renewal prompt, visible before printing.
      header: 'Year',
      render: (p) => <Text c={printedYears.get(p.id) ? undefined : 'dimmed'}>{printedYears.get(p.id) ?? 'Not renewed'}</Text>,
      sortBy: (p) => printedYears.get(p.id),
    },
    {
      header: 'Roles',
      render: (p) => (
        <Group gap={4}>
          {p.isSysadmin && <Badge size="xs" color="red">ADMIN</Badge>}
          {p.isBoardMember && <Badge size="xs" color="blue">BOARD</Badge>}
          {isLiveKeyholder(p) && <Badge size="xs" color="orange">KEYHOLDER</Badge>}
          {!p.isSysadmin && !p.isBoardMember && !isLiveKeyholder(p) && p.isMember && (
            <Badge size="xs">TREEHOUSE MEMBER</Badge>
          )}
        </Group>
      ),
    },
  ];

  return (
    <DataTable
      columns={columns}
      rows={rows}
      getRowKey={(p) => p.id}
      loading={loading}
      error={error}
      emptyMessage={emptyMessage}
      rowProps={(p) => ({ bg: selectedIds.has(p.id) ? 'var(--mantine-color-blue-light)' : undefined })}
    />
  );
}
