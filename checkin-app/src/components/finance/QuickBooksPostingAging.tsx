"use client";

import { Paper, Stack, Table, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";
import { useOrgTime } from "@/components/TimezoneProvider";

type Lane = "expense" | "in-kind" | "income";

interface AgingView {
  thresholdDays: number;
  aged: { lane: Lane; id: string; readyAt: string; ageDays: number }[];
}

const LABEL: Record<Lane, string> = { expense: "Expense", "in-kind": "Gift of goods", income: "Income" };

/** The line above the list: how many records have waited past the threshold, or that none have. */
export function agingLine(view: AgingView): string {
  const n = view.aged.length;
  if (n === 0) return `No record has waited more than ${view.thresholdDays} days to post to QuickBooks.`;
  return `${n} ${n === 1 ? "record has" : "records have"} waited more than ${view.thresholdDays} days to post to QuickBooks, oldest first.`;
}

/** The records waiting to post to QuickBooks longer than the org's warning threshold, oldest first. */
export default function QuickBooksPostingAging() {
  const state = useLoad<AgingView>("/api/finance/quickbooks/aging");
  const { formatDate } = useOrgTime();
  const view = state.data;

  return (
    <Paper withBorder p="md">
      <Stack gap="xs">
        <Text fw={500}>Waiting to post to QuickBooks</Text>
        {state.error && <LoadError what="the posting wait list" message={state.error} onRetry={state.reload} />}
        {view && <Text size="sm">{agingLine(view)}</Text>}
        {view && view.aged.length > 0 && (
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Lane</Table.Th>
                <Table.Th>Record</Table.Th>
                <Table.Th>Ready since</Table.Th>
                <Table.Th>Days waiting</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {view.aged.map((r) => (
                <Table.Tr key={`${r.lane}:${r.id}`}>
                  <Table.Td>{LABEL[r.lane]}</Table.Td>
                  <Table.Td>{r.id}</Table.Td>
                  <Table.Td>{formatDate(r.readyAt)}</Table.Td>
                  <Table.Td>{r.ageDays}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Stack>
    </Paper>
  );
}
