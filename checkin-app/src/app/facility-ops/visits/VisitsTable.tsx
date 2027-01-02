"use client";

import type { RefObject } from 'react';
import { Button, Group, Stack, Table, Text, TextInput, Tooltip, UnstyledButton } from '@mantine/core';
import { IconChevronDown, IconChevronUp, IconDeviceLaptop, IconLock, IconRobot, IconScan, IconSelector, IconUserCheck } from '@tabler/icons-react';
import type { DateInput } from '@/lib/time';
import { OWN_HOUSEHOLD_VISIT_REFUSAL, type VisitFormErrors } from '@/lib/visitTimes';
import type { SortKey, SortState, Visit, VisitSource } from './visits';

const SOURCE_META: Record<VisitSource, { Icon: typeof IconScan; label: string }> = {
  SCANNER: { Icon: IconScan, label: 'Scanner (kiosk badge)' },
  WEB: { Icon: IconDeviceLaptop, label: 'Web (legacy typed form)' },
  TYPED: { Icon: IconDeviceLaptop, label: 'Typed (form clock, not a badge)' },
  LEAD_MARKED: { Icon: IconUserCheck, label: 'Marked present by staff (event window, not measured)' },
  FACILITY_CLOSE: { Icon: IconLock, label: 'Building closed (stamped at the close moment)' },
  AUTO_CLOSE: { Icon: IconRobot, label: 'Nightly sweep (stamped at the scheduled close — likely late)' },
};

const SourceIcon = ({ via }: { via?: VisitSource | null }) => {
  if (!via) return null;
  const { Icon, label } = SOURCE_META[via];
  return (
    <Tooltip label={label} withArrow>
      <Icon size={14} stroke={1.5} style={{ verticalAlign: 'middle', color: 'var(--mantine-color-dimmed)' }} />
    </Tooltip>
  );
};

const SortableTh = ({ k, label, sort, onSort }: { k: SortKey; label: string; sort: SortState; onSort: (key: SortKey) => void }) => {
  const active = sort.key === k;
  const Icon = !active ? IconSelector : sort.dir === 'asc' ? IconChevronUp : IconChevronDown;
  return (
    <Table.Th>
      <UnstyledButton onClick={() => onSort(k)} style={{ font: 'inherit' }}>
        <Group gap={4} wrap="nowrap">
          <span>{label}</span>
          <Icon size={14} stroke={1.5} />
        </Group>
      </UnstyledButton>
    </Table.Th>
  );
};

type EditForm = { arrivedAt: string; departedAt: string };

export function VisitsTable({
  visits, sort, onSort, closedOut, listRemoved, removerNames, formatDateTime, ownHousehold,
  editingVisitId, editForm, setEditForm, editErrors, setEditErrors, editArrivedRef, editDepartedRef,
  onSaveEdit, onCancelEdit, onEdit, onDelete, onRestore,
}: {
  visits: Visit[];
  sort: SortState;
  onSort: (key: SortKey) => void;
  closedOut: boolean;
  listRemoved: boolean;
  removerNames: Map<number, string>;
  formatDateTime: (date: DateInput) => string;
  ownHousehold: (visit: Visit) => boolean;
  editingVisitId: number | null;
  editForm: EditForm;
  setEditForm: (form: EditForm) => void;
  editErrors: VisitFormErrors;
  setEditErrors: (errors: VisitFormErrors) => void;
  editArrivedRef: RefObject<HTMLInputElement | null>;
  editDepartedRef: RefObject<HTMLInputElement | null>;
  onSaveEdit: (visit: Visit) => void;
  onCancelEdit: () => void;
  onEdit: (visit: Visit) => void;
  onDelete: (visit: Visit) => void;
  onRestore: (id: number) => void;
}) {
  return (
    <Table.ScrollContainer minWidth={800}>
      <Table verticalSpacing="sm" highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            <SortableTh sort={sort} onSort={onSort} k="id" label="ID" />
            <SortableTh sort={sort} onSort={onSort} k="participant" label="Participant" />
            <SortableTh sort={sort} onSort={onSort} k="event" label="Event" />
            <SortableTh sort={sort} onSort={onSort} k="arrivedAt" label="Arrived" />
            <SortableTh sort={sort} onSort={onSort} k="departedAt" label="Departed" />
            {closedOut && <Table.Th>Close</Table.Th>}
            {listRemoved && <SortableTh sort={sort} onSort={onSort} k="deletedAt" label="Removed" />}
            <Table.Th>Actions</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {visits.map((v) => (
            <Table.Tr key={v.id}>
              <Table.Td>{v.id}</Table.Td>
              <Table.Td>{v.person?.name || v.person?.email}</Table.Td>
              <Table.Td>{v.event?.name || 'Open Facility'}</Table.Td>

              {editingVisitId === v.id ? (
                <>
                  <Table.Td>
                    <TextInput
                      ref={editArrivedRef}
                      type="datetime-local"
                      size="xs"
                      aria-label="Arrived"
                      value={editForm.arrivedAt}
                      error={editErrors.arrivedAt}
                      onChange={(e) => { setEditForm({ ...editForm, arrivedAt: e.currentTarget.value }); setEditErrors({}); }}
                    />
                  </Table.Td>
                  <Table.Td>
                    <TextInput
                      ref={editDepartedRef}
                      type="datetime-local"
                      size="xs"
                      aria-label="Departed"
                      value={editForm.departedAt}
                      error={editErrors.departedAt}
                      onChange={(e) => { setEditForm({ ...editForm, departedAt: e.currentTarget.value }); setEditErrors({ ...editErrors, departedAt: undefined }); }}
                    />
                  </Table.Td>
                  {closedOut && <Table.Td>#{v.facilityCloseId}</Table.Td>}
                  {listRemoved && <Table.Td />}
                  <Table.Td>
                    <Group gap="xs" wrap="nowrap">
                      <Button size="xs" fz={15} onClick={() => onSaveEdit(v)}>Save</Button>
                      <Button size="xs" fz={15} variant="default" onClick={onCancelEdit}>Cancel</Button>
                    </Group>
                  </Table.Td>
                </>
              ) : (
                <>
                  <Table.Td>
                    <Group gap={6} wrap="nowrap">
                      <span>{formatDateTime(v.arrivedAt)}</span>
                      <SourceIcon via={v.arrivedVia} />
                    </Group>
                  </Table.Td>
                  <Table.Td>
                    {v.departedAt ? (
                      <Group gap={6} wrap="nowrap">
                        <span>{formatDateTime(v.departedAt)}</span>
                        <SourceIcon via={v.departedVia} />
                      </Group>
                    ) : <Text component="span" c="yellow">Active</Text>}
                  </Table.Td>
                  {closedOut && (
                    <Table.Td>{v.facilityCloseId ? <>#{v.facilityCloseId} · {v.departedVia === 'AUTO_CLOSE' ? 'Nightly' : (v.facilityClose?.closedBy?.name ?? 'Closer deleted')}</> : null}</Table.Td>
                  )}
                  {listRemoved && (
                    <Table.Td>
                      {v.deletedAt ? `${removerNames.get(v.deletedById ?? -1) ?? 'Unknown'} · ${formatDateTime(v.deletedAt)}` : null}
                    </Table.Td>
                  )}
                  <Table.Td>
                    {v.deletedAt || v.departedAt ? (
                      <Stack gap={4} align="flex-start">
                        {v.deletedAt ? (
                          <Button size="xs" fz={15} variant="light" disabled={ownHousehold(v)} onClick={() => onRestore(v.id)}>Restore</Button>
                        ) : (
                          <Group gap="xs" wrap="nowrap">
                            <Button size="xs" fz={15} variant="light" disabled={ownHousehold(v)} onClick={() => onEdit(v)}>Edit</Button>
                            <Button size="xs" fz={15} variant="light" color="red" disabled={ownHousehold(v)} onClick={() => onDelete(v)}>Delete</Button>
                          </Group>
                        )}
                        {ownHousehold(v) && <Text size="xs" c="dimmed">{OWN_HOUSEHOLD_VISIT_REFUSAL}</Text>}
                      </Stack>
                    ) : <Text component="span" size="sm" c="dimmed">Still checked in: fix after they badge out or the 11 PM close</Text>}
                  </Table.Td>
                </>
              )}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
