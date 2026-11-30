"use client";

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useRequireRole } from '@/hooks/useRequireRole';
import { MEMBERSHIP_OPS_ADMIN_ROLES } from '@/lib/nav/sections/membershipOps';
import { Stack, Text, TextInput } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { clearError, errorMessage, LoadError, showError, showSuccess } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { AdminEditHouseholdModal } from '@/components/admin/AdminEditHouseholdModal';
import { useOrgTime } from '@/components/TimezoneProvider';

import { PageLoader } from "@/components/ui/PageLoader";
import { householdQueryMatcher, personQueryMatcher } from "@/lib/searchId";
import type { GrantYear, Household, PendingGrant } from './households';
import { HouseholdsTable } from './HouseholdsTable';
import { DenyMembershipModal } from './DenyMembershipModal';
import { GrantModal } from './GrantModal';

const fallbackSuccess = ({ effect, year }: PendingGrant) =>
  effect === "grant" ? `Granted ${year.label}.` : effect === "openRenewal" ? "Renewal opened." : "Application opened.";

export default function AdminHouseholdsPage() {
  const { user: me, ready, loading: authLoading } = useRequireRole(MEMBERSHIP_OPS_ADMIN_ROLES);
  // Certifying a payment is Board-only (the server 403s a sysadmin), so a Grant is
  // hidden from anyone else. Opening a renewal or an application stays.
  const isBoard = me?.isBoardMember === true;
  const { formatDate, today: orgToday } = useOrgTime();
  const today = orgToday();
  const router = useRouter();

  const { data, error, reload } = useLoad<{ households: Household[]; grantYears?: GrantYear[]; renewalProductMissing?: string | null }>(ready ? '/api/membership-ops/households' : null);
  const households = data?.households ?? [];
  // The year in progress and, inside the renewal window, the coming year.
  const [yearInProgress, comingYear] = data?.grantYears ?? [];
  const [editHouseholdId, setEditHouseholdId] = useState<number | null>(null);
  const [filter, setFilter] = useState("");
  const [confirmDenyOpened, { open: openConfirmDeny, close: closeConfirmDeny }] = useDisclosure(false);
  const [pendingDenyHouseholdId, setPendingDenyHouseholdId] = useState<number | null>(null);
  const [grantOpened, { open: openGrantModal, close: closeGrantModal }] = useDisclosure(false);
  const [pendingGrantHouseholdId, setPendingGrantHouseholdId] = useState<number | null>(null);
  const [grantReason, setGrantReason] = useState("");
  // The effect and year the reason modal confirms.
  const [pendingGrant, setPendingGrant] = useState<PendingGrant | null>(null);

  const revokeMembership = async (householdId: number) => {
    clearError('revoke-membership');
    try {
      await api('/api/membership-ops/households', {
        method: 'POST',
        body: JSON.stringify({ householdId, active: false })
      });
      showSuccess('Membership revoked.');
    } catch (e) {
      showError(errorMessage(e), { key: 'revoke-membership' });
    }
  };

  // The server picks the effect at click time and its message names the one it took.
  const grant = async (householdId: number, reason: string, pending: PendingGrant) => {
    clearError('grant-membership');
    try {
      const data = await api<{ message?: string }>('/api/membership-ops/households', {
        method: 'POST',
        body: JSON.stringify({ householdId, year: pending.year.year, reason })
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
    openGrantModal();
  };

  const confirmGrant = async () => {
    if (pendingGrantHouseholdId === null || pendingGrant === null || !grantReason.trim()) return;
    closeGrantModal();
    const householdId = pendingGrantHouseholdId;
    const reason = grantReason.trim();
    setPendingGrantHouseholdId(null);
    await grant(householdId, reason, pendingGrant);
  };

  // Deny blocks login for every member of the household; restore (deny=false) returns it
  // to NONE so they can log in again with no privileges. Separate from grant/revoke.
  const setDenied = async (householdId: number, deny: boolean) => {
    if (deny) {
      setPendingDenyHouseholdId(householdId);
      openConfirmDeny();
      return;
    }
    await doSetDenied(householdId, false);
  };

  const doSetDenied = async (householdId: number, deny: boolean) => {
    clearError('deny-membership');
    try {
      await api('/api/membership-ops/households', {
        method: 'POST',
        body: JSON.stringify({ householdId, deny })
      });
      showSuccess(deny ? 'Membership denied — members can no longer log in.' : 'Membership restored.');
    } catch (e) {
      showError(errorMessage(e), { key: 'deny-membership' });
    }
  };

  const confirmDeny = async () => {
    if (pendingDenyHouseholdId === null) return;
    closeConfirmDeny();
    const householdId = pendingDenyHouseholdId;
    setPendingDenyHouseholdId(null);
    await doSetDenied(householdId, true);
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

  // An unnamed household is listed as "Household #id", so that is what its name
  // has to match on.
  const matchesHousehold = householdQueryMatcher(filter);
  const matchesPerson = personQueryMatcher(filter);
  const filtered = households.filter((h) =>
    matchesHousehold({ id: h.id, name: h.name || `Household #${h.id}` }) ||
    (h.householdMembers?.some(matchesPerson) ?? false)
  );

  return (
    <Stack>
      <Text c="dimmed">
        View all households and toggle their official facility Membership status. Memberships grant
        shop access and other organizational privileges. Denying membership blocks login for every
        member of the household — a household containing a board member must have that role removed first.
      </Text>

      {error && <LoadError what="the households" message={error} onRetry={reload} />}

      <TextInput
        placeholder="Filter by household or participant name, email, or ID"
        value={filter}
        onChange={(e) => setFilter(e.currentTarget.value)}
        maw={400}
      />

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
        onRevoke={revokeMembership}
        onSetDenied={setDenied}
        onOpenGrant={openGrant}
      />}

      <AdminEditHouseholdModal
        householdId={editHouseholdId}
        opened={editHouseholdId !== null}
        onClose={() => setEditHouseholdId(null)}
      />

      <DenyMembershipModal
        opened={confirmDenyOpened}
        onClose={closeConfirmDeny}
        onConfirm={confirmDeny}
      />

      <GrantModal
        opened={grantOpened}
        onClose={closeGrantModal}
        pendingGrant={pendingGrant}
        reason={grantReason}
        setReason={setGrantReason}
        onConfirm={confirmGrant}
      />
    </Stack>
  );
}
