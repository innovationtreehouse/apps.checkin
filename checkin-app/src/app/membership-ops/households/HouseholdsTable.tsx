"use client";

import { Table, Text } from '@mantine/core';
import { HouseholdRow, type HouseholdRowActions } from './HouseholdRow';
import type { Household } from './households';

export function HouseholdsTable({ filtered, ...rowActions }: HouseholdRowActions & { filtered: Household[] }) {
  return (
    <Table.ScrollContainer minWidth={600}>
      <Table verticalSpacing="sm" highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Household</Table.Th>
            <Table.Th>People</Table.Th>
            <Table.Th>Treehouse Member?</Table.Th>
            <Table.Th>Treehouse Member since</Table.Th>
            <Table.Th>Valid until</Table.Th>
            <Table.Th>BG check lapse date</Table.Th>
            <Table.Th>Actions</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {filtered.map((household) => (
            <HouseholdRow key={household.id} household={household} {...rowActions} />
          ))}

          {filtered.length === 0 && (
            <Table.Tr>
              <Table.Td colSpan={7} ta="center">
                <Text c="dimmed" py="md">No households found.</Text>
              </Table.Td>
            </Table.Tr>
          )}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
