"use client";

import { useState } from "react";
import { ActionIcon, Badge, Button, Group, Table, Text, TextInput, Title } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconPencil, IconTrash, IconX } from "@tabler/icons-react";
import { errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { PageContainer } from "@/components/ui/PageContainer";
import { useRequireRole } from "@/hooks/useRequireRole";
import { api, useLoad } from "@/lib/api";
import { formatDateOnly } from "@/lib/time";
import { useOrgTime } from '@/components/TimezoneProvider';
import { visitEditErrors, type VisitFormErrors } from "@/lib/visitTimes";
import { AttendanceTabs } from "../AttendanceTabs";

import { PageLoader } from "@/components/ui/PageLoader";
// A member who is not a lead gets a sibling's visit with no arrival or departure time.
type Visit = { id: number; person?: { name: string }; event?: { name: string }; arrivedAt?: string; departedAt?: string | null };

// A household lead corrects their household members' visits on the same
// trust-first terms as their own — the server flags significant changes to the board.
export default function HouseholdCheckins() {
  const { formatVisitRange, formatDate, formatDateTime, toDatetimeLocal, boxInstant, today } = useOrgTime();
  const { ready, loading: authLoading, user } = useRequireRole([]);
  const [filterDate, setFilterDate] = useState("");
  // Keeps the rows on screen while another date loads; each row acts on its own id.
  const { data, error: loadError, loading, retrying, reload } = useLoad<{ visits?: Visit[] }>(
    ready ? `/api/household/visits?date=${filterDate}` : null,
    { keepPrevious: true },
  );
  const visits = data?.visits ?? [];
  const [editing, setEditing] = useState<number | null>(null);
  const [arrivedAt, setArrived] = useState("");
  const [departedAt, setDeparted] = useState("");
  const [editErrors, setEditErrors] = useState<VisitFormErrors>({});
  const [saving, setSaving] = useState(false);

  const isLead = !!user?.householdLead;

  const startEdit = (v: Visit) => {
    if (!v.arrivedAt || !v.departedAt) return;
    setEditing(v.id);
    setEditErrors({});
    setArrived(toDatetimeLocal(v.arrivedAt));
    setDeparted(toDatetimeLocal(v.departedAt));
  };

  const submit = async (id: number, init: RequestInit, okMessage: string) => {
    setSaving(true);
    try {
      await api(`/api/attendance/manual/${id}`, init);
      showSuccess(okMessage);
      setEditing(null);
    } catch (err) {
      showError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const saveEdit = (v: Visit) => {
    const arrival = boxInstant(arrivedAt, v.arrivedAt);
    const departure = boxInstant(departedAt, v.departedAt);
    const errors = visitEditErrors(v, arrival, departure, new Date());
    setEditErrors(errors);
    if (errors.arrivedAt || errors.departedAt) return;
    void submit(v.id, {
      method: "PATCH",
      body: JSON.stringify({ arrivedAt: arrival, departedAt: departure }),
    }, "Visit updated.");
  };

  const remove = (v: Visit) => modals.openConfirmModal({
    title: "Delete this visit?",
    children: (
      <Text size="sm">
        This deletes the visit for <strong>{v.person?.name || "this household member"}</strong>
        {v.arrivedAt && <> on {formatDate(v.arrivedAt)}</>}. It will no longer count toward their hours.
      </Text>
    ),
    labels: { confirm: "Delete visit", cancel: "Cancel" },
    confirmProps: { color: "red" },
    onConfirm: () => void submit(v.id, { method: "DELETE" }, "Visit deleted."),
  });

  if (authLoading) return <PageLoader />;
  if (!ready) return null;

  return (
    <PageContainer>
      <AttendanceTabs />
      <Group justify="space-between" align="center" wrap="wrap" mb="xs">
        <Title order={1}>Household Check-ins</Title>
        <TextInput
          type="date"
          label="Lookup Date"
          size="xs"
          value={filterDate || today().toISOString().slice(0, 10)}
          onChange={(e) => setFilterDate(e.currentTarget.value)}
        />
      </Group>

      <Text size="sm" c="dimmed" mb="lg">
        {filterDate ? (
          <>Showing activity from <strong>{formatDateOnly(new Date(filterDate).getTime() - 7 * 24 * 60 * 60 * 1000)}</strong> to <strong>{formatDateOnly(new Date(filterDate).getTime() + 7 * 24 * 60 * 60 * 1000)}</strong></>
        ) : (
          <>Showing activity for the <strong>past 7 days</strong></>
        )}
      </Text>


      {loadError ? (
        <LoadError what="your household's visits" message={loadError} onRetry={reload} />
      ) : !data || ((loading || retrying) && visits.length === 0) ? (
        <PageLoader minHeight="20vh" />
      ) : visits.length === 0 ? (
        <Text c="dimmed">No historical visits found for your household.</Text>
      ) : (
        <Table striped highlightOnHover>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Household Member</Table.Th>
              <Table.Th>Event</Table.Th>
              <Table.Th>Arrived</Table.Th>
              <Table.Th>Duration</Table.Th>
              <Table.Th>Status</Table.Th>
              {isLead && <Table.Th />}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {visits.map((v) => (
              <Table.Tr key={v.id}>
                <Table.Td><Text fw={600} c="blue">{v.person?.name || 'Unnamed household member'}</Text></Table.Td>
                <Table.Td>{v.event?.name || 'General Facility Visit'}</Table.Td>
                {editing === v.id ? (
                  <Table.Td colSpan={2}>
                    <Group gap="xs" wrap="nowrap" align="flex-start">
                      <TextInput type="datetime-local" size="xs" value={arrivedAt} error={editErrors.arrivedAt}
                        onChange={(e) => { setArrived(e.currentTarget.value); setEditErrors({}); }} aria-label="Arrival time" />
                      <TextInput type="datetime-local" size="xs" value={departedAt} error={editErrors.departedAt}
                        onChange={(e) => { setDeparted(e.currentTarget.value); setEditErrors((f) => ({ ...f, departedAt: undefined })); }} aria-label="Departure time" />
                    </Group>
                  </Table.Td>
                ) : (
                  <>
                    <Table.Td>{v.arrivedAt && formatDateTime(v.arrivedAt, { dateStyle: 'short', timeStyle: 'short' })}</Table.Td>
                    <Table.Td>{v.arrivedAt && formatVisitRange(v.arrivedAt, v.departedAt ?? undefined)}</Table.Td>
                  </>
                )}
                <Table.Td>{v.arrivedAt && !v.departedAt && <Badge color="yellow" variant="light">Active</Badge>}</Table.Td>
                {isLead && (
                  <Table.Td>
                    {!v.arrivedAt ? null : editing === v.id ? (
                      <Group gap="xs" wrap="nowrap">
                        {/* A closed visit stays closed — the server ignores a
                            cleared departure, so don't offer a save that lies. */}
                        <Button size="xs" onClick={() => saveEdit(v)} loading={saving}
                          disabled={!arrivedAt || (!!v.departedAt && !departedAt)}>
                          Save
                        </Button>
                        <ActionIcon variant="subtle" aria-label="Cancel edit" onClick={() => setEditing(null)}>
                          <IconX size={16} />
                        </ActionIcon>
                      </Group>
                    ) : !v.departedAt ? (
                      <Text size="sm" c="dimmed">Still checked in</Text>
                    ) : (
                      <Group gap="xs" wrap="nowrap">
                        <ActionIcon variant="subtle" aria-label="Edit visit" onClick={() => startEdit(v)}>
                          <IconPencil size={16} />
                        </ActionIcon>
                        <ActionIcon variant="subtle" color="red" aria-label="Delete visit"
                          onClick={() => remove(v)} disabled={saving}>
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Group>
                    )}
                  </Table.Td>
                )}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </PageContainer>
  );
}
