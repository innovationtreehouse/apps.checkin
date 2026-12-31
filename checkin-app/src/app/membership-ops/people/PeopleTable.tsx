"use client";

import Link from "next/link";
import { Button, Group, Table, Text, UnstyledButton } from "@mantine/core";
import { IconChevronDown, IconChevronUp, IconSelector } from "@tabler/icons-react";
import { RoleBadge } from "@/components/ui/RoleBadge";
import { ROLE_FLAGS } from "@/lib/roles";
import { AGE_GROUP_CHOICES, type PersonRow, type SortColumn } from "./participants";

export function PeopleTable({ results, sortBy, sortDir, onToggleSort, isSysAdminOrBoard, noAgeOnly, onEditHousehold, onAssign, onDetails }: {
  results: PersonRow[];
  sortBy: SortColumn;
  sortDir: "asc" | "desc";
  onToggleSort: (col: SortColumn) => void;
  isSysAdminOrBoard: boolean;
  /** The list holds only people with no age on file: show each one's recorded age group, and mark household leads. */
  noAgeOnly: boolean;
  onEditHousehold: (householdId: number) => void;
  onAssign: (person: PersonRow) => void;
  onDetails: (person: PersonRow) => void;
}) {
  const sortedResults = [...results].sort((a, b) => {
    let av: string | number;
    let bv: string | number;
    if (sortBy === "id") {
      av = a.id;
      bv = b.id;
    } else if (sortBy === "household") {
      av = (a.household?.name || "").toLowerCase();
      bv = (b.household?.name || "").toLowerCase();
    } else {
      av = (a[sortBy] || "").toLowerCase();
      bv = (b[sortBy] || "").toLowerCase();
    }
    if (av < bv) return sortDir === "asc" ? -1 : 1;
    if (av > bv) return sortDir === "asc" ? 1 : -1;
    return 0;
  });

  return (
    <Table.ScrollContainer minWidth={700}>
      <Table striped highlightOnHover withTableBorder verticalSpacing="xs">
        <Table.Thead>
          <Table.Tr>
            {([
              { key: "id", label: "ID" },
              { key: "name", label: "Name" },
              { key: "email", label: "Email" },
              { key: "household", label: "Household" },
            ] as const).map((c) => {
              const active = sortBy === c.key;
              const Icon = !active ? IconSelector : sortDir === "asc" ? IconChevronUp : IconChevronDown;
              return (
                <Table.Th key={c.key}>
                  <UnstyledButton onClick={() => onToggleSort(c.key)} style={{ fontWeight: 600, fontSize: "inherit" }}>
                    <Group gap={4} wrap="nowrap">
                      {c.label}
                      <Icon size={14} stroke={1.5} />
                    </Group>
                  </UnstyledButton>
                </Table.Th>
              );
            })}
            {noAgeOnly && <Table.Th>Age group</Table.Th>}
            <Table.Th>
              <Group gap={4} wrap="nowrap">
                Roles
                {isSysAdminOrBoard && <Text component={Link} href="/membership-ops/roles" size="xs" c="blue">Manage</Text>}
              </Group>
            </Table.Th>
            {isSysAdminOrBoard && <Table.Th>Actions</Table.Th>}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {sortedResults.map((p) => (
            <Table.Tr key={p.id}>
              <Table.Td c="dimmed">{p.id}</Table.Td>
              <Table.Td fw={600}>{p.name}</Table.Td>
              <Table.Td>{p.email || <Text span c="dimmed">No email</Text>}</Table.Td>
              <Table.Td>{p.household?.name || <Text span c="dimmed">No household</Text>}</Table.Td>
              {noAgeOnly && (
                <Table.Td>
                  {AGE_GROUP_CHOICES.find(({ group }) => group === p.ageToCome)?.label ?? <Text span c="dimmed">None recorded</Text>}
                </Table.Td>
              )}
              <Table.Td>
                <Group gap={4} wrap="wrap">
                  {noAgeOnly && p.household?.householdMembers.some((m) => m.id === p.id && m.isHouseholdLead) && (
                    <RoleBadge role="householdLead" label="Household lead" size="sm" />
                  )}
                  {ROLE_FLAGS.filter((f) => p[f]).map((f) => (
                    <RoleBadge key={f} role={f} size="sm" />
                  ))}
                </Group>
              </Table.Td>
              {isSysAdminOrBoard && (
                <Table.Td>
                  <Group gap="xs" wrap="nowrap">
                    {p.household ? (
                      <Button size="xs" fz={15} variant="light" onClick={() => onEditHousehold(p.household!.id)}>
                        Household
                      </Button>
                    ) : (
                      <Button size="xs" fz={15} variant="light" onClick={() => onAssign(p)}>
                        Assign
                      </Button>
                    )}
                    <Button size="xs" fz={15} variant="default" onClick={() => onDetails(p)}>
                      Details
                    </Button>
                  </Group>
                </Table.Td>
              )}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
