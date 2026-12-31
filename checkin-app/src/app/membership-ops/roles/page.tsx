"use client";

import { useState } from "react";
import { Card, Group, Stack, Text, UnstyledButton } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { EntityPicker } from "@/components/admin/EntityPicker";
import { RoleBadge, roleLabel } from "@/components/ui/RoleBadge";
import { RolesEditModal, type RolesEditTarget } from "@/components/roles/RolesEditModal";
import { PEOPLE_PICKER_LIMIT, peoplePickerUrl } from "@/lib/peopleSearch";
import { ROLE_FLAGS } from "@/lib/roles";
import { useRequireRole } from "@/hooks/useRequireRole";
import { useOrgTime } from "@/components/TimezoneProvider";
import { MEMBERSHIP_OPS_ADMIN_ROLES } from "@/lib/nav/sections/membershipOps";

type PersonRow = RolesEditTarget & { isYouth?: boolean };

/**
 * Holders-first role editor (roles-foundation rework §6.2) — the SOLE place role grants are
 * edited. One section per role, listing current holders as named pills; a person-picker adds a
 * new holder. Reuses GET /api/roles (already returns every person + the five derived flags) —
 * no new endpoint, no new query.
 */
export default function RolesPage() {
  const { user: me, loading, ready } = useRequireRole(MEMBERSHIP_OPS_ADMIN_ROLES);
  const { data, error: loadError, reload } = useLoad<{ people: PersonRow[] }>(ready ? "/api/roles" : null);
  const people = data?.people ?? [];
  const { data: own } = useLoad<{ household: { householdMembers?: { id: number }[] } | null }>(ready ? "/api/household" : null);
  const [picked, setPicked] = useState<PersonRow | null>(null);
  // The list's row is current after a reread; a person found by search may not be in the list.
  const target = picked && (people.find((row) => row.id === picked.id) ?? picked);
  const ownHousehold = target !== null
    && (target.id === me?.id || !!own?.household?.householdMembers?.some((m) => m.id === target.id));
  const { formatDate } = useOrgTime();

  const holderLabel = (p: PersonRow, flag: string) => {
    const name = p.name || p.email || `Person #${p.id}`;
    if (flag !== 'isKeyVolunteer') return name;
    return p.kvaSignedCurrent
      ? `${name} · signed${p.kvaSignedAt ? ` ${formatDate(p.kvaSignedAt)}` : ''}`
      : `${name} · not signed`;
  };

  if (loading) return null;
  if (!ready) return null;

  return (
    <Stack maw={800} mx="auto">
      <div>
        <Text c="dimmed">Grant or revoke roles. Every change is logged with who granted it and when.</Text>
      </div>

      <Card withBorder radius="md" padding="lg" style={{ overflow: 'visible' }}>
        <EntityPicker<PersonRow>
          label="Add or edit a person's roles"
          placeholder="Search people by name, email, or ID..."
          selectedId={null}
          search={(q) => api<{ people?: PersonRow[] }>(peoplePickerUrl(q))
            .then((data) => data.people ?? [])}
          getOptionLabel={(p) => p.name || p.email || `Person #${p.id}`}
          getOptionDescription={(p) => p.email}
          getOptionDisabledReason={() => (data === null ? "Roles haven't loaded yet" : null)}
          onSelect={setPicked}
          onClear={() => {}}
          limit={PEOPLE_PICKER_LIMIT}
        />
      </Card>

      {loadError ? (
        <LoadError what="roles" message={loadError} onRetry={reload} />
      ) : data === null ? (
        <Text c="dimmed">Loading...</Text>
      ) : (
        ROLE_FLAGS.map((flag) => {
          const holders = people
            .filter((p) => p[flag])
            .sort((a, b) => (a.name || a.email || '').localeCompare(b.name || b.email || ''));
          return (
            <Card key={flag} withBorder radius="md" padding="lg">
              <Group justify="space-between" mb="sm">
                <Text fw={700}>{roleLabel(flag)}</Text>
                <Text c="dimmed" size="sm">{holders.length} {holders.length === 1 ? 'holder' : 'holders'}</Text>
              </Group>
              {holders.length === 0 ? (
                <Text c="dimmed" size="sm">No one holds this role.</Text>
              ) : (
                <Group gap="xs" wrap="wrap">
                  {holders.map((p) => (
                    <UnstyledButton key={p.id} onClick={() => setPicked(p)}>
                      <RoleBadge role={flag} label={holderLabel(p, flag)} size="lg" />
                    </UnstyledButton>
                  ))}
                </Group>
              )}
            </Card>
          );
        })
      )}

      <RolesEditModal
        target={target}
        me={me}
        boardCount={people.filter((p) => p.isBoardMember).length}
        ownHousehold={ownHousehold}
        onClose={() => setPicked(null)}
        onSaved={() => { void reload(); }}
      />
    </Stack>
  );
}
