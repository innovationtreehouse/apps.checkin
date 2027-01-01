"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Box, Button, Card, Checkbox, Group, Select, Stack, Switch, Text, TextInput, Title } from '@mantine/core';
import { modals } from '@mantine/modals';
import { ConfirmButton, errorMessage, HttpError, LoadError, showError, showSuccess, showWarning } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { PEOPLE_PICKER_LIMIT, peoplePickerUrl } from '@/lib/peopleSearch';
import { EntityPicker } from '@/components/admin/EntityPicker';
import { formatDateOnly } from '@/lib/time';
import { useOrgTime } from '@/components/TimezoneProvider';
import { DEADLINE_ACKNOWLEDGEMENT_CODE, parseReminderDays, reservationRefusal } from '@/lib/programs/reservationRules';
import type { ProgramDetail, EligibleOption, ParticipantOption } from './page';
import { CheckLapsedBadge, lapsedCheckIds } from './CheckLapsedBadge';

type Candidate = { personId: number; name: string | null; previousStatus: string; ticked: boolean; verdict: string };
type Administrator = { personId: number; person: { name: string | null; email?: string | null } };
type ReservationBatch = { reserved: number; confirmationDeadline: string | null; insideReminderWindow: boolean };
type StaffedRun = { id: number; name: string; phase: string; reservationsEnabled: boolean; confirmationDeadline: string | null };
type StaffedRuns = { Program: StaffedRun[]; ProgramReservationSetup: { programId: number; remindersSaved: boolean }[] };

const RESERVABLE = new Set(['eligible', 'membership']);

const VERDICT_LABEL: Record<string, string> = {
  eligible: 'Eligible',
  membership: "Membership doesn't cover the run's year",
  'too young': 'Too young',
  'too old': 'Aged out',
  'no date of birth': 'No date of birth',
  'already on run': 'Already on this run',
  'withdrew from run': 'Withdrew from this run',
  'household archived': 'Household archived',
};

const PREVIOUS_LABEL: Record<string, string> = {
  ACTIVE: 'Paid',
  PENDING: 'Unpaid on the previous run',
  WITHDRAWN: 'Withdrew',
  RESERVED: 'Never confirmed',
};

function lateReservationWarning(deadline: string | null): string {
  return `This place is inside the confirmation reminder window. The family will hear from us tomorrow; contact them directly so they confirm before ${deadline ? formatDateOnly(deadline) : 'the deadline'}.`;
}

/**
 * Reservations on this run: the Board's switches, the leader's reminder schedule,
 * administrators, reserving (one person or the carry-over list), moving and unreserving.
 */
export function ProgramReservationsTab({ programId, program, isSysAdminOrBoard, isLeader, reload }: {
  programId: string;
  program: ProgramDetail;
  isSysAdminOrBoard: boolean;
  isLeader: boolean;
  reload: () => Promise<void>;
}) {
  const canSchedule = isSysAdminOrBoard || isLeader;
  return (
    <Stack>
      {isSysAdminOrBoard && <BoardSwitches programId={programId} program={program} reload={reload} />}
      {canSchedule && <ReminderSchedule programId={programId} program={program} reload={reload} />}
      {canSchedule && <Administrators programId={programId} appliesToYear={program.appliesToYear} lapsed={lapsedCheckIds(program)} reloadProgram={reload} />}
      <ReservePlaces programId={programId} program={program} reload={reload} />
    </Stack>
  );
}

async function patchProgram(programId: string, body: Record<string, unknown>): Promise<void> {
  const saved = await api<{ warning?: string | null; notice?: string | null }>(`/api/programs/${programId}`, { method: 'PATCH', body: JSON.stringify(body) });
  for (const message of [saved?.warning, saved?.notice]) if (message) showWarning(message);
}

function BoardSwitches({ programId, program, reload }: { programId: string; program: ProgramDetail; reload: () => Promise<void> }) {
  const [enabled, setEnabled] = useState(program.reservationsEnabled);
  const [deadline, setDeadline] = useState(program.confirmationDeadline?.split('T')[0] ?? '');
  const [ongoing, setOngoing] = useState(program.ongoing);
  const [saving, setSaving] = useState(false);

  const save = async (acknowledgeDeadlineWarnings = false) => {
    setSaving(true);
    try {
      await patchProgram(programId, { reservationsEnabled: enabled, confirmationDeadline: deadline || null, ongoing, acknowledgeDeadlineWarnings });
      showSuccess('Saved.');
      await reload();
    } catch (e) {
      if (e instanceof HttpError && e.code === DEADLINE_ACKNOWLEDGEMENT_CODE) {
        modals.openConfirmModal({
          title: 'Move the confirmation deadline?',
          children: <Text size="sm">{e.message}</Text>,
          labels: { confirm: 'Save anyway', cancel: 'Cancel' },
          onConfirm: () => void save(true),
        });
      } else {
        showError(errorMessage(e));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="sm">Board settings</Title>
      <Stack gap="sm">
        <Switch label="Reservations: the leader and administrators may reserve places" checked={enabled} onChange={(e) => setEnabled(e.currentTarget.checked)} />
        <TextInput type="date" label="Confirmation deadline" description="One date for every reservation on this run." value={deadline} onChange={(e) => setDeadline(e.currentTarget.value)} maw={240} />
        <Checkbox label="Ongoing: a next run is expected" checked={ongoing} onChange={(e) => setOngoing(e.currentTarget.checked)} />
        <Group><Button onClick={() => void save()} loading={saving}>Save</Button></Group>
      </Stack>
    </Card>
  );
}

function ReminderSchedule({ programId, program, reload }: { programId: string; program: ProgramDetail; reload: () => Promise<void> }) {
  const [days, setDays] = useState(program.confirmationReminderDays.join(', '));
  // A blank schedule is named only once a save finds it; a bad one as it is typed.
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const typed = days.split(',').map((d) => d.trim()).filter(Boolean).map(Number);
  const judged = parseReminderDays(typed);

  const save = async () => {
    if (!judged.ok) {
      setTried(true);
      return;
    }
    setSaving(true);
    try {
      await patchProgram(programId, { confirmationReminderDays: typed });
      showSuccess('Reminder schedule saved.');
      await reload();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card withBorder radius="md" padding="lg">
      <Group justify="space-between" mb="sm">
        <Title order={4}>Confirmation reminders</Title>
        <Badge color={program.remindersSaved ? 'green' : 'yellow'} variant="light">{program.remindersSaved ? 'Saved' : 'Not saved yet'}</Badge>
      </Group>
      <Text size="sm" c="dimmed" mb="sm">Days before the deadline on which families still holding a reservation are reminded. Reserving and opening wait until this is saved.</Text>
      <Group align="flex-end">
        <TextInput label="Days before the deadline" placeholder="14, 3" value={days} onChange={(e) => setDays(e.currentTarget.value)}
          error={!judged.ok && (tried || typed.length > 0) && judged.message} />
        <Button onClick={() => void save()} loading={saving}>Save</Button>
      </Group>
    </Card>
  );
}

function Administrators({ programId, appliesToYear, lapsed, reloadProgram }: {
  programId: string;
  appliesToYear: number;
  lapsed: ReadonlySet<number>;
  reloadProgram: () => Promise<void>;
}) {
  const { data, error, reload } = useLoad<{ administrators: Administrator[] }>(`/api/programs/${programId}/administrators`);
  const [picked, setPicked] = useState<ParticipantOption | null>(null);
  const [saving, setSaving] = useState(false);
  const administrators = data?.administrators ?? [];

  const searchAdults = useCallback((query: string): Promise<ParticipantOption[]> =>
    api<{ people?: ParticipantOption[] }>(peoplePickerUrl(query, { filter: 'adults', year: String(appliesToYear) }))
      .then((d) => d.people ?? []), [appliesToYear]);

  /** Resolves to whether the work succeeded. */
  const run = async (work: () => Promise<unknown>, done: string): Promise<boolean> => {
    setSaving(true);
    try {
      await work();
      showSuccess(done);
      setPicked(null);
      await Promise.all([reload(), reloadProgram()]);
      return true;
    } catch (e) {
      showError(errorMessage(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="xs">Administrators</Title>
      <Text size="sm" c="dimmed" mb="sm">An administrator may reserve and unreserve places on this program, and nothing else on it.</Text>
      {error && <LoadError what="the administrators" message={error} onRetry={reload} />}
      <Stack gap="xs" mb="sm">
        {administrators.map((a) => (
          <Group key={a.personId} justify="space-between">
            <Group gap="sm">
              <Text>{a.person.name || 'Unnamed'}{a.person.email ? <Text component="span" c="dimmed" size="sm"> ({a.person.email})</Text> : null}</Text>
              {lapsed.has(a.personId) && <CheckLapsedBadge />}
            </Group>
            <ConfirmButton
              size="xs" variant="default"
              disabled={saving}
              label="Remove"
              title="Remove this administrator?"
              loss={
                <>
                  <strong>{a.person.name || 'This person'}</strong> will no longer be able to reserve or unreserve places on this
                  program as an administrator. You can appoint them again here if they still qualify and the program hasn&apos;t ended.
                </>
              }
              onConfirm={() => run(() => api(`/api/programs/${programId}/administrators?personId=${a.personId}`, { method: 'DELETE' }), 'Administrator removed.')}
            />
          </Group>
        ))}
        {data && administrators.length === 0 && <Text size="sm" c="dimmed">No administrators.</Text>}
      </Stack>
      <Group align="flex-end">
        <Box style={{ flex: 1 }}>
          <EntityPicker<ParticipantOption>
            label="Appoint an administrator"
            placeholder="Start typing to search..."
            selectedId={picked?.id ?? null}
            selectedLabel={picked?.name || 'Unnamed'}
            search={searchAdults}
            limit={PEOPLE_PICKER_LIMIT}
            getOptionLabel={(p) => p.name || 'Unnamed'}
            getOptionDisabledReason={(p) => p.leaderIneligibility ?? null}
            onSelect={setPicked}
            onClear={() => setPicked(null)}
          />
        </Box>
        <Button disabled={!picked || saving}
          onClick={() => picked && void run(() => api(`/api/programs/${programId}/administrators`, { method: 'POST', body: JSON.stringify({ personId: picked.id }) }), 'Administrator appointed.')}>
          Appoint
        </Button>
      </Group>
    </Card>
  );
}

function ReservePlaces({ programId, program, reload }: { programId: string; program: ProgramDetail; reload: () => Promise<void> }) {
  const [picked, setPicked] = useState<EligibleOption | null>(null);
  const [saving, setSaving] = useState(false);
  const today = useOrgTime().today();
  const refusal = reservationRefusal({
    reservationsEnabled: program.reservationsEnabled,
    confirmationDeadline: program.confirmationDeadline ? new Date(program.confirmationDeadline) : null,
    // The page knows only whether the schedule was saved, which is all the rule asks.
    confirmationRemindersSetAt: program.remindersSaved ? today : null,
  }, today);
  const reserved = program.participants.filter((p) => p.status === 'RESERVED');

  const searchEligible = useCallback((query: string): Promise<EligibleOption[]> =>
    api<{ members?: EligibleOption[] }>(`/api/programs/${programId}/eligible-participants?q=${encodeURIComponent(query)}`)
      .then((d) => d.members ?? []), [programId]);

  const reserve = async (personIds: number[]): Promise<boolean> => {
    setSaving(true);
    try {
      const batch = await api<ReservationBatch>(`/api/programs/${programId}/reservations`, { method: 'POST', body: JSON.stringify({ personIds }) });
      showSuccess(`${batch.reserved} place${batch.reserved === 1 ? '' : 's'} reserved. Each household gets one summary tonight.`);
      if (batch.insideReminderWindow) showWarning(lateReservationWarning(batch.confirmationDeadline));
      setPicked(null);
      await reload();
      return true;
    } catch (e) {
      showError(errorMessage(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const unreserve = (personId: number, name: string) => modals.openConfirmModal({
    title: `Remove ${name}'s reservation?`,
    children: <Text size="sm">The seat is free at once. To move someone to another run, use Move to… instead.</Text>,
    labels: { confirm: 'Remove', cancel: 'Cancel' },
    confirmProps: { color: 'red' },
    onConfirm: async () => {
      try {
        await api(`/api/programs/${programId}/reservations/${personId}`, { method: 'DELETE' });
        showSuccess('Reservation removed.');
        await reload();
      } catch (e) {
        showError(errorMessage(e));
      }
    },
  });

  return (
    <>
      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="xs">Reserve a place</Title>
        <Text size="sm" c="dimmed" mb="sm">
          A reservation holds a seat at the Board&apos;s price; the family confirms it
          {program.confirmationDeadline ? <> by <strong>{formatDateOnly(program.confirmationDeadline)}</strong></> : null} and only then owes the fee.
        </Text>
        <Group align="flex-end">
          <Box style={{ flex: 1 }}>
            <EntityPicker<EligibleOption>
              label="Person"
              placeholder="Start typing to search..."
              selectedId={picked?.id ?? null}
              selectedLabel={picked?.name || 'Unnamed'}
              search={searchEligible}
              getOptionLabel={(p) => p.name || 'Unnamed'}
              getOptionDescription={(p) => p.ageWarning && <Badge color="yellow" variant="light">{p.ageWarning}</Badge>}
              onSelect={setPicked}
              onClear={() => setPicked(null)}
            />
          </Box>
          <Button disabled={!picked || saving || refusal !== null} onClick={() => picked && void reserve([picked.id])}>Reserve</Button>
        </Group>
        {refusal && <Text size="sm" c="dimmed" mt="xs">{refusal}</Text>}
      </Card>

      {program.previousRunId !== null && <CarryOver programId={programId} previousName={program.previousRun?.name ?? 'the previous run'} saving={saving} refusal={refusal} reserve={reserve} />}

      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="sm">Reserved places ({reserved.length})</Title>
        <Stack gap="xs">
          {reserved.map((p) => (
            <Group key={p.personId} justify="space-between">
              <Text>{p.person.name || 'Unnamed'}</Text>
              <Group gap="xs">
                <MoveReservation programId={programId} personId={p.personId} name={p.person.name || 'Unnamed'} reload={reload} />
                <Button size="xs" variant="default" color="red" onClick={() => unreserve(p.personId, p.person.name || 'Unnamed')}>Remove</Button>
              </Group>
            </Group>
          ))}
          {reserved.length === 0 && <Text size="sm" c="dimmed">No places are reserved.</Text>}
        </Stack>
      </Card>
    </>
  );
}

/** Moves one reservation from this run to another run the caller staffs. */
function MoveReservation({ programId, personId, name, reload }: {
  programId: string;
  personId: number;
  name: string;
  reload: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const opened = useRef(false);
  const moveButton = useRef<HTMLButtonElement>(null);
  const { data, error, reload: reloadRuns } = useLoad<{ programs: StaffedRuns }>(open ? '/api/programs/reservation-staffed' : null);
  const today = useOrgTime().today().getTime();
  const saved = new Set(data?.programs.ProgramReservationSetup.filter((s) => s.remindersSaved).map((s) => s.programId));
  const runs = (data?.programs.Program ?? []).filter((r) => r.reservationsEnabled && saved.has(r.id) && String(r.id) !== programId
    && r.confirmationDeadline !== null && new Date(r.confirmationDeadline).getTime() > today);

  useEffect(() => {
    if (open) opened.current = true;
    else if (opened.current) moveButton.current?.focus();
  }, [open]);

  const close = () => { setOpen(false); setTarget(null); };

  const move = async () => {
    if (!target) return;
    setSaving(true);
    try {
      await api(`/api/programs/${target}/reservations/${personId}/move`, { method: 'POST', body: JSON.stringify({ fromProgramId: Number(programId) }) });
      showSuccess(`${name}'s reservation moved.`);
      close();
      await reload();
    } catch (e) {
      showError(errorMessage(e));
      // The place may have changed under another user; show its current state.
      await reload();
    } finally {
      setSaving(false);
    }
  };

  if (!open) return <Button ref={moveButton} size="xs" variant="default" onClick={() => setOpen(true)}>Move to…</Button>;
  return (
    <Group gap="xs">
      {error && <LoadError what="your runs" message={error} onRetry={reloadRuns} />}
      <Select size="xs" aria-label={`Move ${name} to`} placeholder={!data ? 'Loading runs…' : runs.length === 0 ? 'No other run takes reservations' : 'Pick a run'}
        data={runs.map((r) => ({ value: String(r.id), label: r.name }))} value={target} onChange={setTarget} />
      <Button size="xs" disabled={!target || saving} loading={saving} onClick={() => void move()}>Move</Button>
      <Button size="xs" variant="subtle" onClick={close}>Cancel</Button>
    </Group>
  );
}

function CarryOver({ programId, previousName, saving, refusal, reserve }: {
  programId: string;
  previousName: string;
  saving: boolean;
  refusal: string | null;
  reserve: (personIds: number[]) => Promise<boolean>;
}) {
  const { data, error, reload } = useLoad<{ candidates: Candidate[] }>(`/api/programs/${programId}/carry-over`);
  const [ticks, setTicks] = useState<Record<number, boolean>>({});
  const candidates = data?.candidates ?? [];
  const isTicked = (c: Candidate) => RESERVABLE.has(c.verdict) && (ticks[c.personId] ?? c.ticked);
  const chosen = candidates.filter(isTicked).map((c) => c.personId);

  const submit = async () => {
    if (await reserve(chosen)) {
      setTicks({});
      await reload();
    }
  };

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="xs">Carry over from {previousName}</Title>
      <Text size="sm" c="dimmed" mb="sm">Untick anyone graduating or not continuing, then reserve the rest together.</Text>
      {error && <LoadError what="the previous roster" message={error} onRetry={reload} />}
      <Stack gap="xs" mb="sm">
        {candidates.map((c) => (
          <Group key={c.personId} justify="space-between" wrap="wrap">
            <Checkbox
              label={c.name || 'Unnamed'}
              checked={isTicked(c)}
              disabled={!RESERVABLE.has(c.verdict)}
              onChange={(e) => { const checked = e.currentTarget.checked; setTicks((t) => ({ ...t, [c.personId]: checked })); }}
            />
            <Group gap="xs">
              <Badge variant="light" color="gray">{PREVIOUS_LABEL[c.previousStatus] ?? c.previousStatus}</Badge>
              <Badge variant="light" color={c.verdict === 'eligible' ? 'green' : c.verdict === 'membership' ? 'yellow' : 'red'}>{VERDICT_LABEL[c.verdict] ?? c.verdict}</Badge>
            </Group>
          </Group>
        ))}
        {data && candidates.length === 0 && <Text size="sm" c="dimmed">Nobody to carry over.</Text>}
      </Stack>
      <Button disabled={chosen.length === 0 || saving || refusal !== null} onClick={() => void submit()}>Reserve {chosen.length} place{chosen.length === 1 ? '' : 's'}</Button>
      {refusal && <Text size="sm" c="dimmed" mt="xs">{refusal}</Text>}
    </Card>
  );
}
