"use client";

import { useState } from 'react';
import { Anchor, Badge, Button, Group, Stack, Table, Text, Tooltip } from '@mantine/core';
import { formatCents } from '@checkin/money';
import { DataTable, type DataTableColumn, type DataTableProps } from '@/components/admin/DataTable';
import { useOrgTime } from '@/components/TimezoneProvider';
import { useShopifyStoreDomain } from '@/components/EnvProvider';
import { OWN_HOUSEHOLD_PROBLEM_MESSAGE } from '@/lib/finance/ownHouseholdProblemMessage';
import { kindTitle, shopifyOrderUrl, type OrderPanel, type PaymentException } from './payments';

export type ProblemActions = {
  onClaim: (id: number) => void;
  onUnclaim: (id: number) => void;
  onResolve: (row: PaymentException) => void;
  onDisputeWon: (row: PaymentException) => void;
};

/** The checkout attributes the panel always lists, present or not. */
const CHECKOUT_ATTRIBUTES = ['Membership_Process_ID', 'Program_ID', 'CheckMeIn_Account_ID', 'CheckMeIn_Checkout_Sig'];
const SIGNATURE = 'CheckMeIn_Checkout_Sig';

/** "#1042", linked to the order in Shopify admin when the store is known. */
function OrderLink({ name, legacyId }: { name: string | null; legacyId: string | null }) {
  const storeDomain = useShopifyStoreDomain();
  const label = name ?? (legacyId ? `Order ${legacyId}` : null);
  if (!label) return null;
  const href = shopifyOrderUrl(storeDomain, legacyId);
  return href ? <Anchor href={href} target="_blank" rel="noreferrer">{label}</Anchor> : <>{label}</>;
}

function money(cents: number, refundedCents: number): string {
  return `${formatCents(cents)}${refundedCents > 0 ? ` (−${formatCents(refundedCents)} refunded)` : ''}`;
}

/** The order behind a problem: lines, checkout attributes, buyer, and other orders that may explain it. */
function OrderDetails({ order }: { order: OrderPanel }) {
  const { formatDateTime } = useOrgTime();
  const present = new Map(order.attributes.map((a) => [a.key, a.value]));
  return (
    <Stack gap="sm" py="xs">
      <Text size="sm">
        <b>Buyer:</b> {order.customerEmail ?? 'no email on the order'}
        {order.processedAt && <> · paid {formatDateTime(order.processedAt)}</>}
      </Text>
      <div>
        <Text size="sm" fw={600}>Lines</Text>
        {order.lines.length === 0 ? (
          <Text size="sm" c="dimmed">No lines in the Shopify copy.</Text>
        ) : (
          <Table withRowBorders={false} verticalSpacing={2} fz="sm">
            <Table.Tbody>
              {order.lines.map((l, i) => (
                <Table.Tr key={i}>
                  <Table.Td>{l.title ?? 'Untitled product'}</Table.Td>
                  <Table.Td>variant {l.variantId ?? 'none'}</Table.Td>
                  <Table.Td>{l.sellsAs ? `sells as ${l.sellsAs}` : 'not a product the app sells'}</Table.Td>
                  <Table.Td>
                    ×{l.currentQuantity}
                    {l.currentQuantity !== l.quantity && ` (of ${l.quantity} bought)`}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </div>
      <div>
        <Text size="sm" fw={600}>Checkout attributes</Text>
        {CHECKOUT_ATTRIBUTES.map((key) => (
          <Text size="sm" key={key}>
            {key}:{' '}
            {!present.has(key) ? (
              <Text span c="dimmed">absent</Text>
            ) : key === SIGNATURE ? (
              'present'
            ) : (
              present.get(key) ?? 'present, empty'
            )}
          </Text>
        ))}
      </div>
      <div>
        <Text size="sm" fw={600}>Other orders from this buyer or for the same product</Text>
        {order.relatedOrders.length === 0 ? (
          <Text size="sm" c="dimmed">None.</Text>
        ) : (
          <Table withRowBorders={false} verticalSpacing={2} fz="sm">
            <Table.Tbody>
              {order.relatedOrders.map((o) => (
                <Table.Tr key={o.legacyId ?? o.name}>
                  <Table.Td><OrderLink name={o.name} legacyId={o.legacyId} /></Table.Td>
                  <Table.Td>{o.processedAt ? formatDateTime(o.processedAt) : '—'}</Table.Td>
                  <Table.Td>{o.financialStatus ?? 'unknown'}{o.cancelledAt && ' · cancelled'}</Table.Td>
                  <Table.Td>{money(o.totalCents, o.totalRefundedCents)}</Table.Td>
                  <Table.Td>{[o.sameEmail && 'same buyer', o.sameVariant && 'same product'].filter(Boolean).join(', ')}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </div>
    </Stack>
  );
}

/** `actions` is null for a viewer who may read the problems but not act on them. */
export function PaymentProblemsTable({ rows, error, busyId, actions }: {
  rows: PaymentException[];
  error?: DataTableProps<PaymentException>['error'];
  busyId: number | null;
  actions: ProblemActions | null;
}) {
  const { formatDateTime } = useOrgTime();
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const toggle = (id: number) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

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
      sortBy: (row) => kindTitle(row.kind),
      render: (row) => (
        <>
          <Text fw={500}>{kindTitle(row.kind)}</Text>
          {row.programName && <Text size="sm" c="dimmed">{row.programName}</Text>}
          {row.reason && (
            <Text size="sm">
              {row.reason}
              {row.reasonAsOfNow && <Text span size="xs" c="dimmed"> (as of now)</Text>}
            </Text>
          )}
          {row.order && (
            <Button size="compact-xs" variant="subtle" px={0} onClick={() => toggle(row.id)} aria-expanded={open.has(row.id)}>
              {open.has(row.id) ? 'Hide order details' : 'Show order details'}
            </Button>
          )}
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
      sortBy: (row) => row.orderName ?? row.shopifyOrderId,
      render: (row) =>
        row.shopifyOrderId ? (
          <>
            <Text size="sm"><OrderLink name={row.orderName} legacyId={row.shopifyOrderId} /></Text>
            {row.live && (
              <Text size="sm" c="dimmed">
                {row.live.financialStatus ?? 'unknown'} · {money(row.live.totalCents, row.live.totalRefundedCents)}
                {row.live.cancelledAt && ' · cancelled'}
              </Text>
            )}
          </>
        ) : (
          <Text size="sm" c="dimmed">No order</Text>
        ),
    },
    {
      header: 'Detected',
      sortBy: (row) => row.detectedAt,
      render: (row) => <Text size="sm" c="dimmed">{formatDateTime(row.detectedAt)}</Text>,
    },
    {
      header: 'Status',
      sortBy: (row) => (row.status === 'ACKNOWLEDGED' ? `claimed ${row.claimedByName?.toLowerCase() ?? ''}` : ''),
      render: (row) =>
        row.status === 'ACKNOWLEDGED' ? (
          <>
            <Text size="sm">{row.claimedByName ? `Claimed by ${row.claimedByName}` : 'Claimed'}</Text>
            {row.claimedAt && <Text size="sm" c="dimmed">{formatDateTime(row.claimedAt)}</Text>}
          </>
        ) : (
          <Text size="sm" c="dimmed">Not claimed</Text>
        ),
    },
  ];
  if (actions) {
    columns.push({
      header: 'Actions',
      align: 'right',
      render: (row) => {
        const disabled = busyId === row.id || row.ownHousehold === true;
        return (
          <Stack gap={4} align="flex-end">
            <Group justify="flex-end" gap="xs" wrap="nowrap">
              {row.status === 'OPEN' ? (
                <Tooltip label="Tell others you're handling this. Fix it outside this page, then mark it as handled." multiline w={260} events={{ hover: true, focus: true, touch: true }}>
                  <Button size="xs" fz={15} variant="light" disabled={disabled} onClick={() => actions.onClaim(row.id)}>
                    Claim
                  </Button>
                </Tooltip>
              ) : (
                <Button size="xs" fz={15} variant="light" disabled={disabled} onClick={() => actions.onUnclaim(row.id)}>
                  Unclaim
                </Button>
              )}
              <Button size="xs" fz={15} variant="light" disabled={disabled} onClick={() => actions.onResolve(row)}>
                Mark as handled
              </Button>
              {row.kind === 'CHARGEBACK' && (
                <Button size="xs" fz={15} variant="light" disabled={disabled} onClick={() => actions.onDisputeWon(row)}>
                  Record dispute won
                </Button>
              )}
            </Group>
            {row.ownHousehold === true && <Text size="sm" c="dimmed" ta="right" maw={320}>{OWN_HOUSEHOLD_PROBLEM_MESSAGE}</Text>}
          </Stack>
        );
      },
    });
  }

  return (
    <DataTable
      columns={columns}
      rows={rows}
      error={error}
      getRowKey={(row) => row.id}
      emptyMessage="No open payment problems."
      renderExpanded={(row) => (row.order && open.has(row.id) ? <OrderDetails order={row.order} /> : null)}
    />
  );
}
