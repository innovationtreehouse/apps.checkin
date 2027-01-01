"use client";

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useRequireRole } from '@/hooks/useRequireRole';
import { MEMBERSHIP_OPS_ADMIN_ROLES } from '@/lib/nav/sections/membershipOps';
import { Button, Group, Stack, Switch, Text, TextInput } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { clearError, errorMessage, LoadError, showError, showSuccess, showWarning } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { isoDay } from '@/lib/time';
import { AdminEditHouseholdModal } from '@/components/admin/AdminEditHouseholdModal';
import { useOrgTime } from '@/components/TimezoneProvider';

import { PageLoader } from "@/components/ui/PageLoader";
import { householdQueryMatcher, personQueryMatcher } from "@/lib/searchId";
import { householdName, type GrantYear, type Household, type PendingGrant } from './households';
import { HouseholdsTable } from './HouseholdsTable';
import { StatusReasonModal, type PendingStatusAction, type StatusAction } from './StatusReasonModal';
import { GrantModal } from './GrantModal';
import { yearMismatchUnacknowledged } from '@/app/membership-ops/applications/CertifyDialog';

const fallbackSuccess = ({ effect, year }: PendingGrant) =>
  effect === "reactivate" ? `Reactivated ${year.label}.` : effect === "grant" ? `Granted ${year.label}.` : effect === "openRenewal" ? "Renewal opened." : "Application opened.";

const LAPSED_REVOKE_REASON = "payment lapsed";

const REVOKE_NO_CHANGE = "No change needed";
const REVOKE_NO_CHANGE_MESSAGE = "No change needed: this household is no longer active.";

const STATUS_SUCCESS: Record<StatusAction, string> = {
  deny: 'Membership denied — household members can no longer log in.',
  restore: 'Membership restored.',
  revoke: 'Membership revoked.',
};

export default function AdminHouseholdsPage() {
  const { user: me, ready, loading: authLoading } = useRequireRole(MEMBERSHIP_OPS_ADMIN_ROLES);
  // Certifying a payment is Board-only (the server 403s a sysadmin), so a Grant is
  // hidden from anyone else. Opening a renewal or an application stays.
  const isBoard = me?.isBoardMember === true;
  const { formatDate, today: orgToday } = useOrgTime();
  const today = orgToday();
  const router = useRouter();

  const [showArchived, setShowArchived] = useState(false);
  const { data, error, reload } = useLoad<{ households: Household[]; grantYears?: GrantYear[]; renewalProductMissing?: string | null }>(
    ready ? `/api/membership-ops/households${showArchived ? '?includeArchived=1' : ''}` : null,
  );
  const households = data?.households ?? [];
  // The year in progress and, inside the renewal window, the coming year.
  const [yearInProgress, comingYear] = data?.grantYears ?? [];
  const [editHouseholdId, setEditHouseholdId] = useState<number | null>(null);
  const [filter, setFilter] = useState("");
  const [pendingStatus, setPendingStatus] = useState<PendingStatusAction | null>(null);
  const [statusReason, setStatusReason] = useState("");
  const [grantOpened, { open: openGrantModal, close: closeGrantModal }] = useDisclosure(false);
  const [pendingGrantHouseholdId, setPendingGrantHouseholdId] = useState<number | null>(null);
  const [grantReason, setGrantReason] = useState("");
  // The effect and year the reason modal confirms.
  const [pendingGrant, setPendingGrant] = useState<PendingGrant | null>(null);
  const [grantAcknowledged, setGrantAcknowledged] = useState(false);
  const grantAppliedFor = pendingGrant?.effect === "grant" ? pendingGrant.appliedFor ?? null : null;

  // Revoking a lapsed household starts from the usual reason; the Board can edit it.
  const openRevoke = (householdId: number, lapsed: boolean) => {
    setStatusReason(lapsed ? LAPSED_REVOKE_REASON : "");
    setPendingStatus({ householdId, action: "revoke" });
  };

  // Deny blocks login for every member of the household; restore returns it to NONE so
  // they can log in again with no privileges. Separate from grant/revoke.
  const openSetDenied = (householdId: number, deny: boolean) => {
    setStatusReason("");
    setPendingStatus({ householdId, action: deny ? "deny" : "restore" });
  };

  const confirmStatus = async () => {
    const reason = statusReason.trim();
    if (pendingStatus === null || !reason) return;
    const { householdId, action } = pendingStatus;
    setPendingStatus(null);
    const errorKey = `${action}-membership`;
    clearError(errorKey);
    try {
      const data = await api<{ message?: string }>('/api/membership-ops/households', {
        method: 'POST',
        body: JSON.stringify(action === "revoke" ? { householdId, active: false, reason } : { householdId, deny: action === "deny", reason })
      });
      // A revoke of a household that is no longer active succeeds without changing anything.
      if (action === "revoke" && data?.message === REVOKE_NO_CHANGE) showWarning(REVOKE_NO_CHANGE_MESSAGE);
      else showSuccess(STATUS_SUCCESS[action]);
    } catch (e) {
      showError(errorMessage(e), { key: errorKey });
    }
  };

  // The server picks the effect at click time and its message names the one it took.
  const grant = async (householdId: number, reason: string, pending: PendingGrant, acknowledgeYearMismatch: boolean) => {
    clearError('grant-membership');
    try {
      const data = await api<{ message?: string }>('/api/membership-ops/households', {
        method: 'POST',
        body: JSON.stringify({ householdId, year: pending.year.year, expectedStatus: pending.expectedStatus, reason, acknowledgeYearMismatch, ...(pending.effect === "reactivate" && { reactivate: true }) })
      });
      showSuccess(data?.message || fallbackSuccess(pending));
    } catch (e) {
      showError(errorMessage(e), { key: 'grant-membership' });
    }
  };

  const openGrant = (householdId: number, pending: PendingGrant) => {
    setPendingGrant(pending);
    setPendingGrantHouseholdId(householdId);
    setGrantReason("");
    setGrantAcknowledged(false);
    openGrantModal();
  };

  const confirmGrant = async () => {
    if (pendingGrantHouseholdId === null || pendingGrant === null || !grantReason.trim()) return;
    if (yearMismatchUnacknowledged(grantAppliedFor, pendingGrant.year.year, grantAcknowledged)) return;
    closeGrantModal();
    const householdId = pendingGrantHouseholdId;
    const reason = grantReason.trim();
    setPendingGrantHouseholdId(null);
    await grant(householdId, reason, pendingGrant, grantAcknowledged);
  };

  const exportMembers = async () => {
    try {
      const { csv } = await api<{ csv: string }>('/api/membership-ops/members/export');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `members-${isoDay(orgToday())}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (e) {
      showError(errorMessage(e), { key: 'members-export' });
    }
  };

  if (authLoading) {
    return <PageLoader />;
  }

  if (!ready) {
    return null;
  }

  if (!data && !error) {
    return <PageLoader />;
  }

  const matchesHousehold = householdQueryMatcher(filter);
  const matchesPerson = personQueryMatcher(filter);
  const filtered = households.filter((h) =>
    matchesHousehold({ id: h.id, name: householdName(h) }) ||
    (h.householdMembers?.some(matchesPerson) ?? false)
  );

  return (
    <Stack>
      <Text c="dimmed">
        View all households and toggle their official facility Membership status. Memberships grant
        shop access and other organizational privileges. Denying membership blocks login for every
        member of the household — a household containing a board member must have that role removed first.
      </Text>

      {isBoard && <Button variant="default" onClick={exportMembers} maw={260}>Download current members (CSV)</Button>}

      {error && <LoadError what="the households" message={error} onRetry={reload} />}

      <Group>
        <TextInput
          placeholder="Filter by household or person name, email, or ID"
          value={filter}
          onChange={(e) => setFilter(e.currentTarget.value)}
          maw={400}
          flex={1}
        />
        <Switch
          label="Show archived households"
          checked={showArchived}
          onChange={(e) => setShowArchived(e.currentTarget.checked)}
        />
      </Group>

      {data && <HouseholdsTable
        filtered={filtered}
        meHouseholdId={me?.householdId}
        isBoard={isBoard}
        today={today}
        formatDate={formatDate}
        yearInProgress={yearInProgress}
        comingYear={comingYear}
        renewalProductMissing={data?.renewalProductMissing}
        navigate={(href) => router.push(href)}
        onEdit={setEditHouseholdId}
        onRevoke={openRevoke}
        onSetDenied={openSetDenied}
        onOpenGrant={openGrant}
      />}

      <AdminEditHouseholdModal
        householdId={editHouseholdId}
        opened={editHouseholdId !== null}
        onClose={() => setEditHouseholdId(null)}
      />

      <StatusReasonModal
        pending={pendingStatus}
        onClose={() => setPendingStatus(null)}
        reason={statusReason}
        setReason={setStatusReason}
        onConfirm={confirmStatus}
      />

      <GrantModal
        opened={grantOpened}
        onClose={closeGrantModal}
        pendingGrant={pendingGrant}
        reason={grantReason}
        setReason={setGrantReason}
        acknowledged={grantAcknowledged}
        onAcknowledge={setGrantAcknowledged}
        onConfirm={confirmGrant}
      />
    </Stack>
  );
}
