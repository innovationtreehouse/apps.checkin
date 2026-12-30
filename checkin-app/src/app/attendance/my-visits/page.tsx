"use client";

import { useState } from "react";
import { ActionIcon, Button, Card, Group, Table, Text, TextInput, Title } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconPencil, IconTrash, IconX } from "@tabler/icons-react";
import { errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { PageContainer } from "@/components/ui/PageContainer";
import { PageLoader } from "@/components/ui/PageLoader";
import { useRequireRole } from "@/hooks/useRequireRole";
import { api, useLoad } from "@/lib/api";
import { useOrgTime } from '@/components/TimezoneProvider';
import { visitEditErrors, type VisitFormErrors } from "@/lib/visitTimes";
import { AttendanceTabs } from "../AttendanceTabs";

type Visit = {
  id: number;
  arrivedAt: string;
  departedAt: string | null;
  event: { name: string } | null;
};

// Self-correction of the member's own visits: every row is editable and
// deletable, no approval step — significant changes are flagged to the board
// server-side (trust-first).
export default function MyVisits() {
  const { formatVisitRange, formatDate, toDatetimeLocal, boxInstant } = useOrgTime();
  const { ready, loading: authLoading } = useRequireRole([]);
  const { data, error: loadError, reload } = useLoad<{ visits: Visit[] }>(ready ? "/api/profile/visits" : null);
  const visits = data?.visits ?? null;
  const [editing, setEditing] = useState<number | null>(null);
  const [arrivedAt, setArrived] = useState("");
  const [departedAt, setDeparted] = useState("");
  const [editErrors, setEditErrors] = useState<VisitFormErrors>({});
  const [saving, setSaving] = useState(false);

  const startEdit = (v: Visit) => {
    setEditing(v.id);
    setEditErrors({});
    setArrived(toDatetimeLocal(v.arrivedAt));
    setDeparted(v.departedAt ? toDatetimeLocal(v.departedAt) : "");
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
        This deletes your visit on {formatDate(v.arrivedAt)}. It will no longer count toward your hours.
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
      <Card withBorder radius="md" padding="lg">
        <Title order={1} mb="md">My Visits</Title>
        <Text c="dimmed" mb="lg">
          Your visits from the last two weeks. Your hours are calculated from
          these records — fix a wrong time or remove a mistaken entry directly.
        </Text>

        {loadError ? <LoadError what="your visits" message={loadError} onRetry={reload} /> : !visits ? <PageLoader /> : visits.length === 0 ? (
          <Text c="dimmed">No visits in the last two weeks.</Text>
        ) : (
          <Table>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Date</Table.Th>
                <Table.Th>Time</Table.Th>
                <Table.Th>Event</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {visits.map((v) => (
                <Table.Tr key={v.id}>
                  <Table.Td>{formatDate(v.arrivedAt)}</Table.Td>
                  <Table.Td>
                    {editing === v.id ? (
                      <Group gap="xs" wrap="nowrap" align="flex-start">
                        <TextInput type="datetime-local" size="xs" value={arrivedAt} error={editErrors.arrivedAt}
                          onChange={(e) => { setArrived(e.currentTarget.value); setEditErrors({}); }} aria-label="Arrival time" />
                        <TextInput type="datetime-local" size="xs" value={departedAt} error={editErrors.departedAt}
                          onChange={(e) => { setDeparted(e.currentTarget.value); setEditErrors((f) => ({ ...f, departedAt: undefined })); }} aria-label="Departure time" />
                      </Group>
                    ) : (
                      formatVisitRange(v.arrivedAt, v.departedAt)
                    )}
                  </Table.Td>
                  <Table.Td>{v.event?.name ?? "—"}</Table.Td>
                  <Table.Td>
                    {editing === v.id ? (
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
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </Card>
    </PageContainer>
  );
}
