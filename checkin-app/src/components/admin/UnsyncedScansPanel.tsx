"use client";

import { useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { personDayHref } from "@/app/facility-ops/visits/visits";
import { ConfirmButton, errorMessage, LoadError, showError } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { Button, Card, Center, Group, Loader, Modal, Stack, Table, Text, Title } from "@mantine/core";
import { hasAnyRole } from "@/lib/nav/gates";
import { FACILITY_RECORD_ROLES } from "@/lib/nav/sections/facilityOps";
import { calendarDayIn, relTime } from "@/lib/time";
import { useDisplayTimezone, useOrgTime } from "@/components/TimezoneProvider";

type UnsyncedScan = {
  id: number;
  timestamp: string;
  location: string | null;
  reviewReason: string | null;
  // Set only when the kiosk read resolved to no person (person is then null).
  scannedValue: string | null;
  // id/name are public-tier, so the response stripper cannot drop them out
  // from under the fallback when a person is present.
  person: { id: number; name: string | null } | null;
};

const who = (s: UnsyncedScan) =>
  s.person
    ? s.person.name ?? `Person #${s.person.id}`
    : `Unreadable badge "${s.scannedValue ?? "?"}"`;

// "40 min late" off lib/time's coarse relTime — the same thresholds every
// other freshness line uses, in the tense the review copy asks for. "just now"
// has no " ago" to swap and reads correctly as-is.
const lateness = (when: string) => relTime(when).replace(/ ago$/, " late");

const REASON_COPY: Record<string, string> = {
  stale_replay: "queued scan arrived after the freshness window — applied at its scan time; check the visit",
  out_of_order: "arrived behind later activity — applied only to the visit it fell in, else held; check the visit",
  clock_suspect: "kiosk clock looked wrong — applied; check the times",
  close_time_uncertain: "scan time too near a building close to tell which side it belongs on — applied at its scan time; check the visit",
  closed_before_delivery: "check-in scanned before a close that reached the server first — recorded as departing at that close; check the visit",
  force_close_review: "keyholder left without confirming a close while others were recorded inside — check who is still in",
  close_stale_roster: "building closed from a kiosk roster taken before someone else checked in — the close was applied; check whether they were swept out",
  close_not_keyholder: "building closed by someone who was not a keyholder when the close arrived — the close was applied",
  facility_closed: "badge scanned while no keyholder was present",
  "client_dead:unresolvable": "badge number matches no one on record — often two badges read as one",
  "client_dead:no_scan_time": "queued scan arrived with no usable scan time — the time shown is when it reached the server; it was scanned earlier",
  conflict_double_in: "check-in while already checked in — they may have been leaving; fix the visit in the manual visits tool",
  conflict_out_no_in: "check-out with no open visit — they may have been arriving; fix the visit in the manual visits tool",
};

// client_dead:<status> is a dynamic family, not a fixed key.
const reasonCopy = (reason: string) => {
  const dead = reason.match(/^client_dead:(\d+)$/);
  if (dead) return `kiosk client failed (HTTP ${dead[1]})`;
  return REASON_COPY[reason] ?? reason;
};

export function UnsyncedScansPanel() {
  const { data, error, reload } = useLoad<{ scans: UnsyncedScan[] }>("/api/system-status/unsynced-scans");
  const scans = data ? data.scans ?? [] : null;
  const [dismissing, setDismissing] = useState<Set<number>>(new Set());
  const [recording, setRecording] = useState<UnsyncedScan | null>(null);
  const [departedAt, setDepartedAt] = useState("");
  const [recordBusy, setRecordBusy] = useState(false);
  const { formatTime, formatDateTime, fromDatetimeLocal } = useOrgTime();
  const timeZone = useDisplayTimezone();
  // Keyholders read this queue but cannot open Visit History.
  const opensVisitHistory = hasAnyRole(useSession().data?.user, FACILITY_RECORD_ROLES);

  function openRecord(scan: UnsyncedScan) {
    setRecording(scan);
    setDepartedAt("");
  }

  // The Visit is written at the scan's own time and closed at a departure the
  // reviewer supplies. The server enforces both.
  async function record() {
    if (!recording) return;
    setRecordBusy(true);
    try {
      await api(`/api/system-status/unsynced-scans/${recording.id}`, {
        method: "POST",
        body: JSON.stringify({
          action: "record",
          departedAt: fromDatetimeLocal(departedAt),
        }),
      });
      setRecording(null);
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setRecordBusy(false);
    }
  }

  async function dismiss(id: number): Promise<boolean> {
    setDismissing((prev) => new Set(prev).add(id));
    try {
      await api(`/api/system-status/unsynced-scans/${id}`, { method: "POST" });
      return true;
    } catch (e) {
      showError(errorMessage(e));
      return false;
    } finally {
      setDismissing((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }

  if (error) return <LoadError what="unsynced scans" message={error} onRetry={reload} />;
  if (!scans) {
    return (
      <Center mih="30vh">
        <Loader />
      </Center>
    );
  }

  if (scans.length === 0) {
    return (
      <Card withBorder radius="md" padding="lg">
        <Text c="green">● No scans awaiting review.</Text>
        <Text size="sm" c="dimmed" mt="xs">
          A kiosk scan that replayed too late, or out of order, is recorded but not applied to
          anyone&apos;s attendance. Those land here for a human to record or dismiss.
        </Text>
      </Card>
    );
  }

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="md">Scans Awaiting Review</Title>
      <Text c="dimmed" size="sm" mb="md">
        These kiosk scans need a look. Most were applied to attendance at their scan time but
        arrived late, out of order, or from a kiosk with a doubtful clock; some could not be
        applied without rewriting the person&apos;s later record. Fix a visit in the manual visits
        tool or record one here, then dismiss the row. Up to 100 shown, newest first.
      </Text>
      <Table.ScrollContainer minWidth={600}>
        <Table striped verticalSpacing="sm">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Scan</Table.Th>
              <Table.Th>Actions</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {scans.map((s) => (
              <Table.Tr key={s.id}>
                <Table.Td>
                  <Stack gap={2}>
                    {/* Row copy: "Person X, scanned 2:14pm, 40 min late". */}
                    <Text>
                      {who(s)}, scanned{" "}
                      {formatTime(s.timestamp, { hour: "numeric", minute: "2-digit" })},{" "}
                      {lateness(s.timestamp)}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {s.reviewReason
                        ? reasonCopy(s.reviewReason)
                        : "parked"}
                      {s.location ? ` · ${s.location}` : ""}
                    </Text>
                  </Stack>
                </Table.Td>
                <Table.Td style={{ whiteSpace: "nowrap", width: 1 }}>
                  <Group gap="xs" justify="flex-end" wrap="nowrap">
                    {s.person && opensVisitHistory && (
                      <Button
                        component={Link}
                        href={personDayHref(s.person.id, calendarDayIn(s.timestamp, timeZone).toISOString().slice(0, 10))}
                        size="xs"
                        variant="subtle"
                      >
                        Visit History
                      </Button>
                    )}
                    {s.person && (
                      <Button size="xs" variant="default" onClick={() => openRecord(s)}>
                        Record visit
                      </Button>
                    )}
                    <ConfirmButton
                      size="xs"
                      variant="subtle"
                      loading={dismissing.has(s.id)}
                      label="Dismiss"
                      title="Dismiss this scan?"
                      loss={
                        <>
                          This takes the scan by <strong>{who(s)}</strong> at {formatDateTime(s.timestamp)} off this list for
                          good{s.person ? ", so a visit can no longer be recorded from it here" : ""}. Attendance stays as it is now.
                        </>
                      }
                      onConfirm={() => dismiss(s.id)}
                    />
                  </Group>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>

      <Modal
        opened={recording !== null}
        onClose={() => setRecording(null)}
        title="Record this visit"
      >
        {recording && (
          <Stack gap="sm">
            <Text size="sm">
              {/* Names the zone, which the departure input below also uses. */}
              Writes a visit for {who(recording)} arriving{" "}
              {formatDateTime(recording.timestamp, { timeZoneName: "short" })} — the scan&apos;s own
              time, not now.
            </Text>
            <label>
              <Text size="sm" span>They left at (same time zone): </Text>
              <input
                type="datetime-local"
                aria-label="Departure time"
                value={departedAt}
                onChange={(e) => setDepartedAt(e.currentTarget.value)}
              />
            </label>
            <Group justify="flex-end" gap="xs">
              <Button variant="subtle" onClick={() => setRecording(null)}>Cancel</Button>
              <Button
                onClick={record}
                loading={recordBusy}
                disabled={!departedAt}
              >
                Record visit
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </Card>
  );
}
