"use client";

import { useState, useMemo } from "react";
import { Badge, Button, Card, Chip, Group, Stack, Switch, Text, TextInput, Title } from "@mantine/core";
import { AlertBanner } from "@/components/admin/AlertBanner";
import { ConfirmButton, errorMessage, invalidateLoads, LoadError, NETWORK_FAILURE_TEXT, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { DataTable, type DataTableColumn } from "@/components/admin/DataTable";
import { useRequireRole } from "@/hooks/useRequireRole";
import { MEMBERSHIP_OPS_ADMIN_ROLES } from "@/lib/nav/sections/membershipOps";
import { PageLoader } from "@/components/ui/PageLoader";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { formatDateOnly } from "@/lib/time";
import { useOrgTime } from "@/components/TimezoneProvider";
import type { VolunteerRow, VolunteerRowStatus } from "@/types/volunteerRoster";

const STATUS_CHIPS: { value: VolunteerRowStatus; label: string; color: string }[] = [
  { value: "VOLUNTEER", label: "Volunteer Family", color: "green" },
  { value: "IN_PROGRESS", label: "Signup in progress", color: "blue" },
  { value: "BLOCKED", label: "Application blocked", color: "orange" },
  { value: "DESIGNATED", label: "Pre-designated", color: "gray" },
  { value: "NEXT_RENEWAL", label: "Takes effect next renewal", color: "yellow" },
  { value: "REVOKED", label: "Revoked", color: "red" },
  { value: "INACTIVE", label: "No live application", color: "gray" },
];

const chipFor = (status: VolunteerRowStatus) => STATUS_CHIPS.find((c) => c.value === status);

// Sort order for the Status column: most-settled first, so the roster reads
// active volunteers → in-flight → not-yet-members.
const STATUS_RANK = Object.fromEntries(STATUS_CHIPS.map((c, i) => [c.value, i]));

// memberSince is a @db.Date calendar day, so it is UTC-pinned; a designation's
// createdAt is a true instant and takes the org's zone. See lib/time.ts.
const memberSinceText = (iso: string | null) => (iso ? formatDateOnly(iso) : "—");

/** A person on file with an address the Board is designating. */
type AddressHolder = { personName: string; householdId: number; householdName: string; hasMembership: boolean; signInVerified: boolean };

export default function VolunteerMembershipsPage() {
  const { ready, loading: authLoading } = useRequireRole(MEMBERSHIP_OPS_ADMIN_ROLES);
  // A designation's createdAt is an instant, so it renders in the org's display zone.
  const { formatDate } = useOrgTime();
  const [newEmail, setNewEmail] = useState("");
  const { data, error: loadError, reload } = useLoad<{ rows?: VolunteerRow[] }>(ready ? "/api/membership-ops/volunteer-memberships" : null);
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const [saving, setSaving] = useState(false);
  const [warning, setWarning] = useState<string | undefined>();
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [search, setSearch] = useState("");
  const [statuses, setStatuses] = useState<string[]>([]);
  const [showInactive, setShowInactive] = useState(false);
  // An existing person the typed email matched; the Board confirms before their household changes.
  const [match, setMatch] = useState<{ email: string; personName: string; householdId: number; householdName: string; isVolunteerFamily: boolean } | null>(null);
  // Everyone on file with the last address the Board entered, signed in or not.
  const [holders, setHolders] = useState<{ email: string; matches: AddressHolder[] } | null>(null);


  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      // A household with no live application is off the default roster — unless a
      // designation hangs off it, since this row carries its only Remove action.
      if (!showInactive && r.status === "INACTIVE" && r.designations.length === 0) return false;
      if (statuses.length > 0 && !statuses.includes(r.status)) return false;
      if (!q) return true;
      return [r.householdName, r.email, ...r.leads, ...r.designations.map((d) => d.email)]
        .some((v) => v?.toLowerCase().includes(q));
    });
  }, [rows, search, statuses, showInactive]);

  if (authLoading) {
    return <PageLoader />;
  }

  if (!ready) {
    return null;
  }

  const addDesignation = async (confirmHouseholdId?: number) => {
    setEmailError(undefined);
    if (!newEmail.trim()) return;
    if (!isValidEmail(newEmail)) { setEmailError("A valid email is required."); return; }
    setSaving(true);
    setWarning(undefined);
    try {
      // The add stays on fetch because its refusal carries `matches`, which the kit's HttpError drops.
      const res = await fetch("/api/settings/membership/volunteer-designations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(confirmHouseholdId === undefined ? { email: newEmail } : { email: newEmail, confirmHouseholdId }),
      });
      const data = await res.json().catch(() => ({}));
      setHolders(data.matches?.length ? { email: newEmail, matches: data.matches } : null);
      if (res.ok && data.requiresConfirmation) {
        setMatch({ email: newEmail, ...data.match });
      } else if (res.ok) {
        setNewEmail("");
        setMatch(null);
        if (data.warning) { setWarning(data.warning); }
        else { showSuccess(confirmHouseholdId === undefined ? "Designation added." : "Household set as a volunteer household."); }
        invalidateLoads();
      } else { setMatch(null); showError(typeof data.error === "string" ? data.error : errorMessage(data)); }
    } catch { showError(NETWORK_FAILURE_TEXT); }
    finally { setSaving(false); }
  };

  const removeDesignation = async (id: number): Promise<boolean> => {
    setSaving(true);
    setWarning(undefined);
    try {
      await api(`/api/settings/membership/volunteer-designations?id=${id}`, { method: "DELETE" });
      showSuccess("Designation removed.");
      await reload();
      return true;
    } catch (e) { showError(errorMessage(e)); return false; }
    finally { setSaving(false); }
  };

  const columns: DataTableColumn<VolunteerRow>[] = [
    {
      header: "Household",
      sortBy: (r) => r.householdName,
      render: (r) =>
        r.householdName ?? <Text c="dimmed" fs="italic">Not signed up yet</Text>,
    },
    {
      header: "Lead(s)",
      sortBy: (r) => r.leads[0],
      render: (r) => (r.leads.length ? r.leads.join(", ") : "—"),
    },
    { header: "Email", sortBy: (r) => r.email, render: (r) => r.email ?? "—" },
    {
      header: "Status",
      sortBy: (r) => STATUS_RANK[r.status],
      render: (r) => {
        const chip = chipFor(r.status);
        return <Badge color={chip?.color} variant="light">{chip?.label ?? r.status}</Badge>;
      },
    },
    { header: "Treehouse Member since", sortBy: (r) => r.memberSince, render: (r) => memberSinceText(r.memberSince) },
    {
      header: "Designated",
      sortBy: (r) => r.designations[0]?.createdAt,
      render: (r) =>
        r.designations.length === 0 ? "—" : (
          <Stack gap={2}>
            {r.designations.map((d) => (
              <Text key={d.id} size="sm">{formatDate(d.createdAt)}</Text>
            ))}
          </Stack>
        ),
    },
    {
      header: "",
      align: "right",
      // One Remove per designation, each naming its own email. A designation is an
      // EMAIL-level record but this row is HOUSEHOLD-level once the household
      // exists, so on those rows a bare "Remove" doesn't say what it removes.
      // Only a row that is still just an email can drop the address.
      render: (r) => (
        <Stack gap={4} align="flex-end">
          {r.designations.map((d) => (
            <ConfirmButton
              key={d.id}
              variant="subtle"
              size="compact-sm"
              disabled={saving}
              aria-label={`Remove ${d.email}`}
              label={r.householdId != null ? `Remove ${d.email}` : "Remove"}
              title="Remove this designation?"
              loss={
                <>
                  <strong>{d.email}</strong> will no longer give a household the volunteer membership fee when it applies
                  or renews. A household already marked as a Volunteer Family keeps its mark. You can add the address
                  again below.
                </>
              }
              onConfirm={() => removeDesignation(d.id)}
            />
          ))}
        </Stack>
      ),
    },
  ];

  return (
    <Stack>
      <AlertBanner message={warning} tone="warning" />

      <Card withBorder radius="md" padding="lg">
        <Title order={3} mb="xs">Volunteer Families</Title>
        <Text c="dimmed" mb="md">
          Households on the volunteer membership fee, plus emails designated ahead of signup. If one
          of those emails applies for membership, that whole household is treated as a volunteer
          only family (lower membership fee).
        </Text>

        <Group gap="sm" wrap="wrap" mb="md" align="flex-end">
          <TextInput
            w={280}
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            placeholder="Search household, lead, or email"
            aria-label="Search volunteers"
          />
          <Chip.Group multiple value={statuses} onChange={setStatuses}>
            <Group gap="xs">
              {/* Every status gets a chip, unconditionally. Gating INACTIVE on the
                  switch left the designation-carrying inactive row (which the row
                  filter keeps for its Remove) badged with no chip to filter on. */}
              {STATUS_CHIPS.map((c) => (
                <Chip key={c.value} value={c.value} color={c.color} size="sm" variant="outline">
                  {c.label}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
          <Switch
            label="Show inactive"
            checked={showInactive}
            onChange={(e) => setShowInactive(e.currentTarget.checked)}
          />
        </Group>

        {loadError && <LoadError what="the volunteer roster" message={loadError} onRetry={reload} />}
        {(data || !loadError) && (
          <DataTable
            columns={columns}
            rows={visibleRows}
            getRowKey={(r) => r.key}
            loading={!data}
            minWidth={900}
            emptyMessage={
              rows.length === 0
                ? "No volunteers or designations yet."
                : !showInactive && !statuses.length && !search.trim()
                    && rows.every((r) => r.status === "INACTIVE" && r.designations.length === 0)
                  ? "No active volunteers. Turn on Show inactive to see archived households."
                  : "No volunteers match this filter."
            }
          />
        )}
      </Card>

      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="xs">Designate a volunteer email</Title>
        <Group gap="sm" wrap="wrap" align="flex-end">
          <TextInput
            w={320}
            value={newEmail}
            onChange={(e) => { setNewEmail(e.currentTarget.value); setEmailError(undefined); setMatch(null); setHolders(null); }}
            error={emailError}
            placeholder="volunteer@example.com"
            aria-label="Volunteer email"
          />
          <Button disabled={saving || !!match} onClick={() => addDesignation()}>Add</Button>
        </Group>
        {match && (
          <Stack gap="xs" mt="md">
            <Text>
              {match.email} belongs to <b>{match.personName}</b> in the <b>{match.householdName}</b> household.
              {match.isVolunteerFamily
                ? " That household is already a volunteer household."
                : " Confirm to set that household as a volunteer household."}
            </Text>
            <Group gap="sm">
              <Button disabled={saving || match.isVolunteerFamily} onClick={() => addDesignation(match.householdId)}>Confirm household</Button>
              <Button variant="subtle" disabled={saving} onClick={() => setMatch(null)}>Cancel</Button>
            </Group>
          </Stack>
        )}
        {holders && (
          <Stack gap={4} mt="md">
            <Text size="sm">Everyone on file with {holders.email}:</Text>
            {holders.matches.map((h) => (
              <Text size="sm" key={`${h.householdId}-${h.personName}`}>
                <b>{h.personName}</b>, {h.householdName} household — {h.signInVerified ? "signed in with this address" : "has never signed in with this address"}
                {h.hasMembership ? "" : ", no membership"}
              </Text>
            ))}
          </Stack>
        )}
      </Card>
    </Stack>
  );
}
