"use client";

import { Badge, Button, Group, Text } from '@mantine/core';
import { formatCents } from '@checkin/money';
import { DataTable, type DataTableColumn } from '@/components/admin/DataTable';
import { useOrgTime } from '@/components/TimezoneProvider';
import type { PaymentException } from './payments';

export type ProblemActions = {
  onAcknowledge: (id: number) => void;
  onResolve: (row: PaymentException) => void;
};

/** `actions` is null for a viewer who may read the problems but not act on them. */
export function PaymentProblemsTable({ rows, busyId, actions }: {
  rows: PaymentException[];
  busyId: number | null;
  actions: ProblemActions | null;
}) {
  const { formatDateTime } = useOrgTime();

  const columns: DataTableColumn<PaymentException>[] = [
    {
      header: 'Severity',
      sortBy: (row) => row.severity,
      render: (row) => (
        <Badge color={row.severity === 'CRITICAL' ? 'red' : 'yellow'} variant="light">
          {row.severity}
        </Badge>
      ),
    },
    {
      header: 'Problem',
      sortBy: (row) => row.kind,
      render: (row) => (
        <>
          <Text fw={500}>{row.kind.replace(/_/g, ' ')}</Text>
          {row.programName && <Text size="sm" c="dimmed">{row.programName}</Text>}
          {row.detail && <Text size="sm" c="dimmed">{row.detail}</Text>}
        </>
      ),
    },
    {
      header: 'Family',
      sortBy: (row) => row.familyName?.toLowerCase() ?? row.familyEmail?.toLowerCase() ?? '',
      render: (row) => (
        <>
          <Text fw={500}>{row.familyName ?? '—'}</Text>
          {row.familyEmail && <Text size="sm" c="dimmed">{row.familyEmail}</Text>}
        </>
      ),
    },
    {
      header: 'Live payment',
      render: (row) =>
        row.live ? (
          <>
            <Text size="sm">{row.live.financialStatus ?? 'unknown'}</Text>
            <Text size="sm" c="dimmed">
              {formatCents(row.live.totalCents)}
              {row.live.totalRefundedCents > 0 && ` (−${formatCents(row.live.totalRefundedCents)} refunded)`}
              {row.live.cancelledAt && ' · cancelled'}
            </Text>
          </>
        ) : (
          <Text size="sm" c="dimmed">{row.shopifyOrderId ? `Order ${row.shopifyOrderId}` : 'No order'}</Text>
        ),
    },
    {
      header: 'Detected',
      sortBy: (row) => row.detectedAt,
      render: (row) => <Text size="sm" c="dimmed">{formatDateTime(row.detectedAt)}</Text>,
    },
  ];
  if (actions) {
    columns.push({
      header: 'Actions',
      align: 'right',
      render: (row) => (
        <Group justify="flex-end" gap="xs" wrap="nowrap">
          {row.status === 'OPEN' && (
            <Button size="xs" fz={15} variant="light" disabled={busyId === row.id} onClick={() => actions.onAcknowledge(row.id)}>
              Acknowledge
            </Button>
          )}
          <Button size="xs" fz={15} variant="light" disabled={busyId === row.id} onClick={() => actions.onResolve(row)}>
            Resolve
          </Button>
        </Group>
      ),
    });
  }

  return (
    <DataTable
      columns={columns}
      rows={rows}
      getRowKey={(row) => row.id}
      emptyMessage="No open payment problems."
    />
  );
}
