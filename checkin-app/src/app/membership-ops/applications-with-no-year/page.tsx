"use client";

import { useState } from "react";
import { Button, Card, Group, Select, Stack, Table, Text, Title } from "@mantine/core";
import { clearError, errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { useRequireRole } from "@/hooks/useRequireRole";
import { PageLoader } from "@/components/ui/PageLoader";
import { AlertBanner } from "@/components/admin/AlertBanner";
import { useOrgTime } from "@/components/TimezoneProvider";
import { membershipYearLabel } from "@/lib/programYear";
import { MEMBERSHIP_BOARD_ROLES } from "@/lib/nav/sections/membershipOps";

type Row = {
  id: number;
  kind: "INITIAL" | "RENEWAL";
  paidAt: string;
  shopifyOrderId?: string | null;
  orgMembership?: { household: { id: number; name: string } } | null;
};

type Load = { OrgMembershipProcess?: Row[]; MembershipYearVariant?: { membershipYear: number }[] };

const chipKey = (id: number) => `set-year-${id}`;

export default function ApplicationsWithNoYearPage() {
  const { ready, loading } = useRequireRole(MEMBERSHIP_BOARD_ROLES);
  const { formatDate } = useOrgTime();
  const { data, error, reload } = useLoad<Load>(ready ? "/api/membership-ops/applications-with-no-year" : null);
  const [picked, setPicked] = useState<Record<number, string | null>>({});
  const [saving, setSaving] = useState<number | null>(null);

  if (loading) return <PageLoader />;
  if (!ready) return null;

  const rows = data?.OrgMembershipProcess ?? [];
  const yearOptions = (data?.MembershipYearVariant ?? []).map((v) => ({ value: String(v.membershipYear), label: membershipYearLabel(v.membershipYear) }));

  const setYear = async (row: Row) => {
    const year = Number(picked[row.id]);
    setSaving(row.id);
    try {
      await api(`/api/membership-ops/applications-with-no-year`, { method: "POST", body: JSON.stringify({ processId: row.id, year }), invalidate: false });
      clearError(chipKey(row.id));
      showSuccess(`Application #${row.id} is now for ${membershipYearLabel(year)}.`);
      await reload();
    } catch (e) {
      showError(errorMessage(e), { key: chipKey(row.id), title: `Set the year on application #${row.id}` });
    } finally {
      setSaving(null);
    }
  };

  return (
    <Card withBorder>
      <Stack>
        <Title order={3}>Applications with no year</Title>
        <Text size="sm" c="dimmed">
          Paid joining applications and renewals that record no membership year. Pick the year each payment bought, then Set it.
        </Text>
        {error && <LoadError what="the applications with no year" message={error} onRetry={reload} />}
        {!error && data && rows.length === 0 && <Text>Every paid application has a year.</Text>}
        {!error && data && rows.length > 0 && yearOptions.length === 0 && (
          <AlertBanner
            tone="error"
            message="No year can be set: either no membership year boundary is set, or no membership year up to next year has its Shopify variant. Set them in membership settings."
          />
        )}
        {rows.length > 0 && (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Household</Table.Th>
                <Table.Th>Kind</Table.Th>
                <Table.Th>Paid</Table.Th>
                <Table.Th>Shopify order</Table.Th>
                <Table.Th>Year</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((row) => {
                const household = row.orgMembership?.household;
                return (
                  <Table.Tr key={row.id}>
                    <Table.Td>{household ? `${household.name} (#${household.id})` : "—"}</Table.Td>
                    <Table.Td>{row.kind === "INITIAL" ? "Join" : "Renewal"}</Table.Td>
                    <Table.Td>{formatDate(row.paidAt)}</Table.Td>
                    <Table.Td>{row.shopifyOrderId ?? "—"}</Table.Td>
                    <Table.Td>
                      <Select
                        aria-label={`Year for application #${row.id}`}
                        placeholder="Pick a year"
                        data={yearOptions}
                        value={picked[row.id] ?? null}
                        onChange={(v) => setPicked((p) => ({ ...p, [row.id]: v }))}
                      />
                    </Table.Td>
                    <Table.Td>
                      <Group justify="flex-end">
                        <Button size="xs" disabled={!picked[row.id] || saving !== null} loading={saving === row.id} onClick={() => void setYear(row)}>
                          Set
                        </Button>
                      </Group>
                    </Table.Td>
                  </Table.Tr>
                );
              })}
            </Table.Tbody>
          </Table>
        )}
      </Stack>
    </Card>
  );
}
