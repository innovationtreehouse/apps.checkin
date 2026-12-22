"use client";

import { useState } from 'react';
import { Alert, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { errorMessage, HttpError, showError, showSuccess } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { DataTable, type DataTableColumn } from '@/components/admin/DataTable';
import { useRequireRole } from '@/hooks/useRequireRole';
import { PAYMENT_PLAN_ROLES } from '@/lib/nav/sections/revenueOps';
import { useOrgTime } from '@/components/TimezoneProvider';
import { notifyNavRefresh } from '@/lib/nav-refresh';
import { sharesHousehold } from '@/lib/conflictOfInterest';
import { PageLoader } from "@/components/ui/PageLoader";

// The Shopify reconciliation queue: PENDING_HOLD_FAILED rows only (the apply-time
// Shopify -1 failed, so the request is open but no seat was ever removed —
// inventoryHeldAt is null). Disjoint from the scholarship queue by construction
// (same endpoint, ?queue=holds). The safe resolution is "Confirm manual hold":
// the board member removes the seat in Shopify BY HAND, then confirms here, which
// records the hold and hands the row back to the normal approve/deny flow.
// Finance decides the request itself, so only finance sees the approve/deny
// buttons and only the Board sees the manual-hold one.
type HoldFailedRow = {
  programId: number;
  personId: number;
  pendingSince: string;
  person: { id: number; name: string | null; email: string; householdId: number | null };
  program: { id: number; name: string };
};

type Target = { programId: number; personId: number } | null;

export default function ShopifyHoldsPage() {
  const { formatDateTime } = useOrgTime();
  const { user: me, ready, loading: authLoading } = useRequireRole(PAYMENT_PLAN_ROLES);
  const decides = me?.isFinance === true;
  const holds = me?.isBoardMember === true;
  // Conflict of interest mirrors the scholarship queue: no actor may approve/deny
  // their OWN household's request (server enforces; this is UX). It does NOT gate
  // the manual-hold action — that confers no benefit.
  const ownHousehold = (row: HoldFailedRow) =>
    sharesHousehold(me?.householdId, row.person.householdId);

  // Each read logs a finance view, so it reads once on mount and once after this page's own write, with no retry.
  const { data, error: loadError, reload } = useLoad<{ ProgramParticipant?: HoldFailedRow[] }>(
    ready ? '/api/finance-ops/payment-plans?queue=holds' : null,
    { retry: false, reconnect: false, skipWriteReload: true },
  );

  const [holdOpened, { open: openHold, close: closeHold }] = useDisclosure(false);
  const [approveOpened, { open: openApprove, close: closeApprove }] = useDisclosure(false);
  const [denyOpened, { open: openDeny, close: closeDeny }] = useDisclosure(false);
  const [target, setTarget] = useState<Target>(null);
  // The row whose write is in flight; its buttons stay disabled so a second click can't send again.
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const rowKey = (programId: number, personId: number) => `${programId}-${personId}`;

  // One POST helper for all three actions; each moves the row out of this queue
  // (manual-hold → scholarship queue; approve → ACTIVE; deny → denied).
  const post = async (url: string, successMsg: string) => {
    if (!target) return;
    const { programId, personId } = target;
    setTarget(null);
    setBusyKey(rowKey(programId, personId));
    try {
      await api(url, { method: 'POST', body: JSON.stringify({ programId, personId }) });
      await reload();
      notifyNavRefresh();
      showSuccess(successMsg);
    } catch (e) {
      showError(errorMessage(e));
      if (e instanceof HttpError) await reload();
    } finally {
      setBusyKey(null);
    }
  };

  const openFor = (row: HoldFailedRow, which: 'hold' | 'approve' | 'deny') => {
    setTarget({ programId: row.programId, personId: row.personId });
    ({ hold: openHold, approve: openApprove, deny: openDeny })[which]();
  };

  if (authLoading) return <PageLoader />;
  if (!ready) return null;

  const columns: DataTableColumn<HoldFailedRow>[] = [
    {
      header: 'Participant',
      sortBy: (r) => r.person.name?.toLowerCase() ?? r.person.email.toLowerCase(),
      render: (r) => (
        <>
          <Text fw={500}>{r.person.name}</Text>
          <Text size="sm" c="dimmed">{r.person.email}</Text>
        </>
      ),
    },
    {
      header: 'Program',
      sortBy: (r) => r.program.name.toLowerCase(),
      render: (r) => <Text fw={500}>{r.program.name}</Text>,
    },
    {
      header: 'Requested On',
      sortBy: (r) => r.pendingSince,
      render: (r) => <Text size="sm" c="dimmed">{formatDateTime(r.pendingSince)}</Text>,
    },
    {
      header: 'Actions',
      align: 'right',
      render: (r) => (
        <Group justify="flex-end" gap="xs" wrap="nowrap">
          {decides && (
            <>
              <Button
                size="xs" fz={15} color="red" variant="subtle"
                disabled={ownHousehold(r) || busyKey === rowKey(r.programId, r.personId)}
                title={ownHousehold(r) ? "You can't deny your own household's plan — someone outside your household must." : undefined}
                onClick={() => openFor(r, 'deny')}
              >
                Deny request without holding a seat
              </Button>
              <Button
                size="xs" fz={15} color="red" variant="subtle"
                disabled={ownHousehold(r) || busyKey === rowKey(r.programId, r.personId)}
                title={ownHousehold(r) ? "You can't approve your own household's plan — someone outside your household must." : undefined}
                onClick={() => openFor(r, 'approve')}
              >
                Approve request without holding a seat
              </Button>
            </>
          )}
          {holds && (
            <Button size="xs" fz={15} color="blue" disabled={busyKey === rowKey(r.programId, r.personId)} onClick={() => openFor(r, 'hold')}>
              Confirm manual hold
            </Button>
          )}
        </Group>
      ),
    },
  ];

  return (
    <Stack>
      <Text c="dimmed">
        These scholarship / payment-plan requests were recorded, but the automatic Shopify
        seat reservation failed — <strong>no seat has been removed from Shopify yet</strong>.
        The applicant has done everything required; it is the board&apos;s job to finish placing
        the hold.{' '}
        {holds
          ? <>Remove the seat in Shopify by hand, then use <strong>Confirm manual hold</strong>.</>
          : <>A Board member removes the seat in Shopify by hand, then confirms the manual hold here.</>}
      </Text>
      {!decides && (
        <Text size="sm" c="dimmed">Finance decides whether to approve or deny a request.</Text>
      )}

      {!data && !loadError ? <PageLoader /> : (
        <DataTable
          columns={columns}
          rows={data?.ProgramParticipant ?? []}
          error={loadError ? { what: 'the reconciliation queue', message: loadError, onRetry: reload } : null}
          getRowKey={(r) => `${r.programId}-${r.personId}`}
          emptyMessage="No failed seat holds to reconcile."
        />
      )}

      {/* Confirm manual hold — the safe path. */}
      <Modal
        opened={holdOpened}
        onClose={closeHold}
        title={<Text span fw={700} fz="lg">Confirm manual seat hold</Text>}
        centered
      >
        <Text mb="md">
          Only confirm this <strong>after</strong> you have removed one seat for this program in the
          Shopify admin by hand. This records that the seat is held; it does <strong>not</strong> change
          Shopify itself.
        </Text>
        <Text mb="lg" size="sm" c="dimmed">
          Once confirmed, the request moves to the Program Payment Plan queue for the normal approve or deny.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={closeHold}>Cancel</Button>
          <Button color="blue" onClick={() => { closeHold(); post('/api/finance-ops/payment-plans/manual-hold', 'Manual hold recorded — request moved to the payment-plan queue.'); }}>
            I&apos;ve removed the seat — confirm
          </Button>
        </Group>
      </Modal>

      {/* Approve without a hold — dangerous: no seat is held, so approving comps a phantom seat. */}
      <Modal
        opened={approveOpened}
        onClose={closeApprove}
        title={<Text span fw={700} fz="lg" c="red">Approve without a held seat?</Text>}
        centered
      >
        <Alert color="red" mb="md">
          No Shopify seat is held for this request. Approving now comps a seat that was never
          taken out of Shopify — the program can then oversell.
        </Alert>
        <Text mb="lg">
          {holds
            ? <>The correct fix is <strong>Confirm manual hold</strong> on this Shopify Hold Reconciliation
              queue first (remove the seat in Shopify, then record it), which returns the request to the
              normal approval flow.</>
            : <>The correct fix is for the Board to confirm a manual hold on this Shopify Hold Reconciliation
              queue first (remove the seat in Shopify, then record it), which returns the request to the
              normal approval flow.</>}{' '}
          Do this only if you deliberately intend to comp this seat.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={closeApprove}>Go back</Button>
          <Button color="red" onClick={() => { closeApprove(); post('/api/finance-ops/payment-plans', 'Approved — no seat was held.'); }}>
            Approve request without holding a seat
          </Button>
        </Group>
      </Modal>

      {/* Deny without a hold — same red gate; denial without a held seat is also deliberate. */}
      <Modal
        opened={denyOpened}
        onClose={closeDeny}
        title={<Text span fw={700} fz="lg" c="red">Deny without a held seat?</Text>}
        centered
      >
        <Alert color="red" mb="md">
          No Shopify seat is held for this request. This row is here because the seat reservation
          failed, not because the applicant did anything wrong. Denying sends the family back to
          paying normally.
        </Alert>
        <Text mb="lg">
          {holds
            ? <>Prefer <strong>Confirm manual hold</strong> on this Shopify Hold Reconciliation queue so the
              request can be judged on the normal payment-plan queue.</>
            : <>Prefer asking the Board to confirm a manual hold on this Shopify Hold Reconciliation queue so
              the request can be judged on the normal payment-plan queue.</>}{' '}
          Do this only if you intend to deny the request outright.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={closeDeny}>Go back</Button>
          <Button color="red" onClick={() => { closeDeny(); post('/api/finance-ops/payment-plans/refuse', 'Denied — no seat was held. The family goes back to paying normally.'); }}>
            Deny request without holding a seat
          </Button>
        </Group>
      </Modal>
    </Stack>
  );
}
