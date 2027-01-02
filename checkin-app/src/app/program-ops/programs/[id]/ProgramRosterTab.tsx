"use client";

import { useCallback, useState } from 'react';
import { ActionIcon, Alert, Badge, Box, Button, Card, Checkbox, Flex, Group, List, Menu, Modal, Radio, SimpleGrid, Stack, Text, Textarea, TextInput, Title } from '@mantine/core';
import { IconDotsVertical } from '@tabler/icons-react';
import { useDisclosure } from '@mantine/hooks';
import { modals } from '@mantine/modals';
import { errorMessage, HttpError, showError, showWarning } from '@checkin/component-ui';
import { api } from '@/lib/api';
import { useCloseIfGone } from '@/hooks/useCloseIfGone';
import { EntityPicker } from '@/components/admin/EntityPicker';
import { useOrgTime } from '@/components/TimezoneProvider';
import { formatPhone } from '@/lib/phone';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { SELF_GRANT_REFUSAL_MESSAGE } from '@/lib/membership/selfGrantGuard';
import { OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL } from '@/lib/programs/rules/handEnrollment';
import { REMOVAL_REASON_MAX_LEN } from '@/lib/programs/rules/removalReason';
import { LengthCount } from '@/components/ui/LengthCount';
import type { EnrollmentLimit } from '@/lib/programs/participantEnrollment';
import type { ProgramDetail, EligibleOption } from './page';
import { CheckLapsedBadge, lapsedCheckIds } from './CheckLapsedBadge';

type Participant = ProgramDetail['participants'][number];

// Roster mutation routes answer with these advisory fields.
type ApiFeedback = { notice?: string; warning?: string } | null;

// The household's leads, minus the participant themselves when they lead their
// own household — an adult enrolled in a program is not their own parent.
function parentsOf(p: Participant) {
  return (p.person.household?.householdMembers ?? []).filter(m => m.id !== p.personId);
}

function ageLabel(age: Participant['age']) {
  return age == null ? 'age unknown' : String(age);
}

// Contact fields are absent for a viewer the stripper denied them to, so a
// parent can legitimately render as a bare name.
function formatParent(m: ReturnType<typeof parentsOf>[number]) {
  const contact = [m.phone ? formatPhone(m.phone) : null, m.email || null].filter(Boolean).join(', ');
  return contact ? `${m.name || 'Unnamed'} - ${contact}` : (m.name || 'Unnamed');
}

// A row menu keeps Remove a deliberate second click away from the roster.
function RowActions({ name, onEnroll, onRemove }: { name: string; onEnroll?: () => void; onRemove?: () => void }) {
  if (!onEnroll && !onRemove) return null;
  return (
    <Menu position="bottom-end" withinPortal>
      <Menu.Target>
        <ActionIcon variant="subtle" color="gray" aria-label={`Actions for ${name}`}>
          <IconDotsVertical size={16} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown>
        {onEnroll && <Menu.Item onClick={onEnroll}>Enroll</Menu.Item>}
        {onRemove && <Menu.Item color="red" onClick={onRemove}>Remove</Menu.Item>}
      </Menu.Dropdown>
    </Menu>
  );
}

type Basis = 'OUTSIDE_PAYMENT' | 'MATCHED_ORDER' | 'COMP';
// Who the Enroll dialog is for: someone picked from the search, or an unpaid place on the roster.
type EnrollTarget = { personId: number; name: string };
// An enrollment waiting on the Board's answer about the limits it would skip.
type LimitQuestion = { target: EnrollTarget; fields: Record<string, unknown>; limits: EnrollmentLimit[] };

/** The limits a refusal asks about; empty for a refusal this viewer cannot override. */
function limitsToConfirm(e: unknown): EnrollmentLimit[] {
  if (!(e instanceof HttpError)) return [];
  const { limits } = (e.body ?? {}) as { limits?: EnrollmentLimit[] };
  return Array.isArray(limits) ? limits : [];
}

type ProgramRosterTabProps = {
  programId: string;
  program: Pick<ProgramDetail, 'volunteers' | 'staffChecks' | 'participants' | 'startAt' | 'minAge' | 'maxAge' | 'orgMemberPriceCents' | 'nonOrgMemberPriceCents'>;
  isSysAdminOrBoard: boolean;
  /** The leader, the Board or a sysadmin: whose volunteer changes and removals the server accepts. */
  canManageRoster: boolean;
  isBoardMember: boolean;
  /** Board or Finance: enrolls without a store payment, never in their own household. */
  canEnrollByHand: boolean;
  viewerHouseholdId: number | null;
  fetchProgram: () => Promise<void>;
};

export function ProgramRosterTab({ programId, program, isSysAdminOrBoard, canManageRoster, isBoardMember, canEnrollByHand, viewerHouseholdId, fetchProgram }: ProgramRosterTabProps) {
  const { formatDateTime } = useOrgTime();
  const [saving, setSaving] = useState(false);
  const [newVolId, setNewVolId] = useState("");
  const [volLabel, setVolLabel] = useState("");
  const [volOwnHousehold, setVolOwnHousehold] = useState(false);
  const [newPartId, setNewPartId] = useState("");
  const [partLabel, setPartLabel] = useState("");
  const [partOwnHousehold, setPartOwnHousehold] = useState(false);
  const [confirmRemoveVolOpened, { open: openConfirmRemoveVol, close: closeConfirmRemoveVol }] = useDisclosure(false);
  const [pendingRemoveVolId, setPendingRemoveVolId] = useState<number | null>(null);
  const [enrollTarget, setEnrollTarget] = useState<EnrollTarget | null>(null);
  const [basis, setBasis] = useState<Basis | null>(null);
  const [orderId, setOrderId] = useState("");
  const [enrollNote, setEnrollNote] = useState("");
  const [limitQuestion, setLimitQuestion] = useState<LimitQuestion | null>(null);
  // Whose place the remove dialog is open for.
  const [pendingRemovePersonId, setPendingRemovePersonId] = useState<number | null>(null);
  const [removeReason, setRemoveReason] = useState("");
  // Which of the dialog's two choices is being saved.
  const [removing, setRemoving] = useState<'remove' | 'withdraw' | null>(null);

  const lapsed = lapsedCheckIds(program);
  const ownHouseholdStaff = new Set((program.staffChecks ?? []).filter(c => c.ownHousehold).map(c => c.personId));
  const volRefusal = newVolId && volOwnHousehold ? SELF_GRANT_REFUSAL_MESSAGE : null;
  const sortedVolunteers = program.volunteers ? [...program.volunteers].sort((a, b) => (b.isCore ? 1 : 0) - (a.isCore ? 1 : 0)) : [];
  const activeParticipants = program.participants.filter(p => p.status === 'ACTIVE');
  const pendingParticipants = program.participants.filter(p => p.status === 'PENDING');
  const reservedParticipants = program.participants.filter(p => p.status === 'RESERVED');
  // An active place on a priced program is paid: only the Board removes it, with a reason.
  // The roster carries no payment fields, so the Board gives a reason for every active
  // place; one paid before the price was zeroed is refused for others by the server.
  const isPriced = (program.orgMemberPriceCents ?? 0) > 0 || (program.nonOrgMemberPriceCents ?? 0) > 0;
  // Only a Board member outside the household removes a paid place; nobody else is offered it.
  const outsideOwnHousehold = (p: Participant) => viewerHouseholdId == null || p.person.householdId !== viewerHouseholdId;
  const mayRemoveActive = (p: Participant) => canManageRoster && (!isPriced || (isBoardMember && outsideOwnHousehold(p)));
  // Finance enrolls here but does not remove places.
  const mayRemovePending = canManageRoster && (isSysAdminOrBoard || !canEnrollByHand);
  const mayRemove = (p: Participant) => (p.status === 'ACTIVE' ? mayRemoveActive(p) : p.status === 'PENDING' && mayRemovePending);
  // The remove dialog follows the roster's current row, which a reread can change while it is open.
  const pendingRemovePart = program.participants.find(p => p.personId === pendingRemovePersonId);
  const removeNeedsReason = pendingRemovePart?.status === 'ACTIVE' && isBoardMember;
  const trimmedReason = removeReason.trim();
  const reasonTooLong = trimmedReason.length > REMOVAL_REASON_MAX_LEN;
  const removeBlocked = removeNeedsReason && (!trimmedReason || reasonTooLong);
  // A place that offers this viewer no Remove counts as gone.
  const closeRemoveIfGone = useCloseIfGone(
    (personId) => program.participants.some(p => p.personId === personId && mayRemove(p)),
    (personId) => setPendingRemovePersonId((open) => (open === personId ? null : open)),
  );

  // A rejected roster change must say so: otherwise the row just stays put, as if it worked.
  // `onRefused` runs on a 400, 403 or 409, where the roster shown may be out of date.
  const mutate = async (path: string, init: RequestInit, onRefused?: () => Promise<void>): Promise<{ data: ApiFeedback } | null> => {
    try {
      return { data: await api<ApiFeedback>(path, init) };
    } catch (e) {
      showError(errorMessage(e));
      if (e instanceof HttpError && [400, 403, 409].includes(e.status)) await onRefused?.();
      return null;
    }
  };

  // A volunteer whose background check isn't current is never refused: the assigner presses
  // Got it and the save is sent again with the acknowledgement.
  const saveVolunteer = async (method: 'POST' | 'PATCH', body: Record<string, unknown>, name: string, onSaved?: () => void): Promise<void> => {
    try {
      await api<ApiFeedback>(`/api/programs/${programId}/volunteers`, { method, body: JSON.stringify(body) });
      onSaved?.();
      await fetchProgram();
    } catch (e) {
      if (e instanceof HttpError && e.code === CHECK_ACKNOWLEDGEMENT_CODE && !body.acknowledgeCheck) {
        modals.openConfirmModal({
          title: `${name} isn't current on their background check`,
          children: <Text size="sm">{e.message}</Text>,
          labels: { confirm: 'Got it', cancel: 'Cancel' },
          onConfirm: async () => {
            setSaving(true);
            try {
              await saveVolunteer(method, { ...body, acknowledgeCheck: true }, name, onSaved);
            } finally {
              setSaving(false);
            }
          },
        });
        return;
      }
      showError(errorMessage(e));
    }
  };

  // Volunteer + participant pickers both search this program's eligible members.
  const searchEligible = useCallback((query: string): Promise<EligibleOption[]> =>
    api<{ members?: EligibleOption[] }>(`/api/programs/${programId}/eligible-participants?q=${encodeURIComponent(query)}`)
      .then((data) => data.members ?? []), [programId]);

  const handleAddVolunteer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newVolId) return;
    setSaving(true);
    try {
      await saveVolunteer('POST', { personId: parseInt(newVolId) }, volLabel || 'This person', () => { setNewVolId(""); setVolLabel(""); });
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveVolunteer = (personId: number) => {
    setPendingRemoveVolId(personId);
    openConfirmRemoveVol();
  };

  const confirmRemoveVolunteer = async () => {
    if (pendingRemoveVolId === null) return;
    closeConfirmRemoveVol();
    const personId = pendingRemoveVolId;
    setPendingRemoveVolId(null);
    const ok = await mutate(`/api/programs/${programId}/volunteers`, { method: 'DELETE', body: JSON.stringify({ personId }) });
    if (ok) await fetchProgram();
  };

  const handleToggleCore = async (personId: number, isCore: boolean, name: string) => {
    setSaving(true);
    try {
      await saveVolunteer('PATCH', { personId, isCore }, name);
    } finally {
      setSaving(false);
    }
  };

  const openEnroll = (target: EnrollTarget) => {
    setEnrollTarget(target);
    setBasis(null); setOrderId(""); setEnrollNote("");
  };

  // A free program has no payment to account for: staff add from the roster directly.
  const canAdd = isPriced ? canEnrollByHand : isSysAdminOrBoard;
  // The server refuses an own-household enrollment only when it names a basis, so never on a free program.
  const partRefusal = canAdd && isPriced && newPartId && partOwnHousehold ? OWN_HOUSEHOLD_HAND_ENROLLMENT_REFUSAL : null;

  const handleAddParticipant = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPartId) return;
    const target = { personId: parseInt(newPartId), name: partLabel };
    if (isPriced) openEnroll(target);
    else enroll(target, {});
  };

  const doEnroll = () => {
    if (!enrollTarget || !basis) return;
    enroll(enrollTarget, {
      basis,
      ...(basis === 'MATCHED_ORDER' && { shopifyOrderId: orderId.trim() }),
      ...(enrollNote.trim() && { note: enrollNote.trim() }),
    });
  };

  // Sent first without an override. When limits apply, the server names them all and the Board
  // is asked; a yes waives only the limits it was shown, so a new one is asked about again.
  const enroll = async (target: EnrollTarget, fields: Record<string, unknown>, acknowledged: EnrollmentLimit[] = []) => {
    const { personId } = target;
    setSaving(true);
    try {
      const data = await api<ApiFeedback>(`/api/programs/${programId}/participants`, {
        method: 'POST',
        body: JSON.stringify({
          personId,
          ...fields,
          ...(acknowledged.length > 0 && { override: true, acknowledgedLimits: acknowledged.map((l) => l.code) }),
        }),
      });
      if (data?.warning) showWarning(data.warning);
      setLimitQuestion(null);
      setEnrollTarget(null);
      if (String(personId) === newPartId) { setNewPartId(""); setPartLabel(""); }
      await fetchProgram();
    } catch (e) {
      const limits = limitsToConfirm(e);
      if (limits.length > 0) {
        setLimitQuestion({ target, fields, limits });
        return;
      }
      setLimitQuestion(null);
      showError(errorMessage(e));
      // A 409 is a double submit or a stale view.
      if (e instanceof HttpError && e.status === 409) await fetchProgram();
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveParticipant = (p: Participant) => {
    setPendingRemovePersonId(p.personId);
    setRemoveReason("");
  };

  // "remove" deletes a place nobody took up; "withdraw" keeps it as history.
  const confirmRemoveParticipant = async (mode: 'remove' | 'withdraw') => {
    if (pendingRemovePersonId === null) return;
    const personId = pendingRemovePersonId;
    const body = removeNeedsReason ? { personId, mode, reason: trimmedReason } : { personId, mode };
    setRemoving(mode);
    try {
      const result = await mutate(
        `/api/programs/${programId}/participants`,
        { method: 'DELETE', body: JSON.stringify(body) },
        async () => { await fetchProgram(); closeRemoveIfGone(personId); },
      );
      if (result) {
        if (result.data?.notice) showWarning(result.data.notice);
        if (result.data?.warning) showWarning(result.data.warning);
        await fetchProgram();
        setPendingRemovePersonId(null);
      }
    } finally {
      setRemoving(null);
    }
  };

  const cancelRemoveParticipant = () => { if (!removing) setPendingRemovePersonId(null); };

  return (
    <Stack gap="xl">
      {/* Volunteers */}
      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="md">Volunteers ({program.volunteers.length})</Title>
        {canManageRoster && (
          <form onSubmit={handleAddVolunteer}>
            <Group align="flex-end" gap="md" mb={volRefusal ? 'xs' : 'lg'} wrap="wrap">
              <Box style={{ flex: 1, minWidth: 200 }}>
                <EntityPicker<EligibleOption>
                  label="Assign Volunteer"
                  placeholder="Start typing to search..."
                  selectedId={newVolId || null}
                  selectedLabel={volLabel}
                  search={searchEligible}
                  getOptionLabel={(p) => p.name || 'Unnamed'}
                  onSelect={(p) => { setNewVolId(p.id.toString()); setVolLabel(p.name || 'Unnamed'); setVolOwnHousehold(p.ownHousehold); }}
                  onClear={() => { setNewVolId(""); setVolLabel(""); }}
                />
              </Box>
              <Button type="submit" disabled={saving || !newVolId || volRefusal !== null}>Add</Button>
            </Group>
            {volRefusal && <Text size="sm" c="dimmed" mb="lg">{volRefusal}</Text>}
          </form>
        )}

        {program.volunteers.length === 0 ? <Text c="dimmed">No volunteers assigned.</Text> : (
          <Stack gap="xs">
            {sortedVolunteers.map(v => {
              // Only making core is refused, so a core volunteer's box stays usable to clear.
              const coreRefusal = !v.isCore && ownHouseholdStaff.has(v.personId) ? SELF_GRANT_REFUSAL_MESSAGE : null;
              return (
              <Group key={v.personId} justify="space-between" p="sm" style={{ borderRadius: 6, background: 'var(--mantine-color-default-hover)' }}>
                <Group gap="md" wrap="wrap">
                  <Text fw={500}>{v.person.name || 'Unnamed'}{v.person.email && <Text component="span" c="dimmed" size="sm"> ({v.person.email})</Text>}</Text>
                  {canManageRoster ? (
                    <Checkbox size="xs" checked={!!v.isCore} disabled={saving || coreRefusal !== null} description={coreRefusal} onChange={e => handleToggleCore(v.personId, e.currentTarget.checked, v.person.name || 'This person')}
                      label={<Text size="sm" c={v.isCore ? 'yellow' : undefined}>Core Volunteer</Text>} />
                  ) : v.isCore && <Text size="sm" c="yellow">Core Volunteer</Text>}
                  {lapsed.has(v.personId) && <CheckLapsedBadge />}
                </Group>
                {canManageRoster && <Button size="compact-xs" variant="subtle" color="red" onClick={() => handleRemoveVolunteer(v.personId)}>Remove</Button>}
              </Group>
              );
            })}
          </Stack>
        )}
      </Card>

      {/* Active Participants */}
      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="md">Active Participants ({activeParticipants.length})</Title>
        <form onSubmit={handleAddParticipant}>
          {/* On a phone the Program Lead notice stacks above the picker instead of squeezing beside it. */}
          <Flex
            direction={{ base: canAdd ? 'row' : 'column-reverse', sm: 'row' }}
            align={{ base: canAdd ? 'flex-end' : 'stretch', sm: 'flex-end' }}
            gap="md"
            mb={partRefusal ? 'xs' : 'lg'}
            wrap="wrap"
          >
            <Box style={{ flex: 1, minWidth: 200 }}>
              <EntityPicker<EligibleOption>
                label="Assign Participant"
                placeholder="Start typing to search..."
                selectedId={newPartId || null}
                selectedLabel={partLabel}
                search={searchEligible}
                getOptionLabel={(p) => p.name || 'Unnamed'}
                getOptionDescription={(p) => p.ageWarning && <Badge color="yellow" variant="light">⚠️ {p.ageWarning}</Badge>}
                onSelect={(p) => { setNewPartId(p.id.toString()); setPartLabel(p.name || 'Unnamed'); setPartOwnHousehold(p.ownHousehold); }}
                onClear={() => { setNewPartId(""); setPartLabel(""); }}
              />
            </Box>
            {!canAdd ? (
              <Alert color="yellow" variant="light" style={{ flex: 1 }}>
                ⚠️ Only the Board or Finance enroll participants here. Participants enroll themselves and pay via Shopify.
              </Alert>
            ) : (
              <Button type="submit" disabled={saving || !newPartId || partRefusal !== null}>Enroll</Button>
            )}
          </Flex>
          {partRefusal && <Text size="sm" c="dimmed" mb="lg">{partRefusal}</Text>}
        </form>


        {activeParticipants.length === 0 ? <Text c="dimmed">No active participants yet.</Text> : (
          <Stack gap="xs">
            {activeParticipants.map(p => {
              const parents = parentsOf(p);
              // A viewer not granted emergency contacts still receives the rows, without a name or phone.
              const contacts = p.person.household?.emergencyContacts ?? [];
              return (
              <Card key={p.personId} withBorder radius="sm" padding="sm">
                <Group justify="space-between">
                  <Text fw={700} c="blue">{p.person.name || 'Unnamed'}{p.age !== undefined && <Text component="span" c="dimmed" size="sm"> ({ageLabel(p.age)})</Text>}</Text>
                  {mayRemoveActive(p) && <RowActions name={p.person.name || 'Unnamed'} onRemove={() => handleRemoveParticipant(p)} />}
                </Group>
                <SimpleGrid cols={{ base: 1, sm: 2 }} mt="xs" spacing="xs">
                  {p.person.email && <Text size="sm" c="dimmed"><strong>Email:</strong> {p.person.email}</Text>}
                  {p.person.phone && <Text size="sm" c="dimmed"><strong>Phone:</strong> {formatPhone(p.person.phone)}</Text>}
                  {p.person.household && (
                    <>
                      <Text size="sm" c="dimmed" style={{ gridColumn: '1 / -1' }}>
                        <strong>Parent/Guardian:</strong>{' '}
                        {parents.length > 0 ? parents.map(formatParent).join('; ') : 'N/A'}
                      </Text>
                      {contacts.every(c => c.name) && (
                        <Text size="sm" c="dimmed" style={{ gridColumn: '1 / -1' }}>
                          <strong>Emergency Contact{contacts.length > 1 ? 's' : ''}:</strong>{' '}
                          {contacts.length > 0 ? contacts.map((c) => `${c.name} - ${formatPhone(c.phone)}`).join('; ') : 'N/A'}
                        </Text>
                      )}
                    </>
                  )}
                </SimpleGrid>
              </Card>
              );
            })}
          </Stack>
        )}
      </Card>

      {/* Pending Participants */}
      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="md">Pending Participants ({pendingParticipants.length})</Title>
        {pendingParticipants.length === 0 ? <Text c="dimmed">No pending participants.</Text> : (
          <Stack gap="xs">
            {pendingParticipants.map(p => (
              <Card key={p.personId} withBorder radius="sm" padding="sm">
                <Group justify="space-between">
                  <Text fw={700} c="yellow">{p.person.name || 'Unnamed'}{p.age !== undefined && <Text component="span" c="dimmed" size="sm"> ({ageLabel(p.age)})</Text>}</Text>
                  <RowActions
                    name={p.person.name || 'Unnamed'}
                    onEnroll={canEnrollByHand && outsideOwnHousehold(p) ? () => openEnroll({ personId: p.personId, name: p.person.name || 'Unnamed' }) : undefined}
                    onRemove={mayRemovePending ? () => handleRemoveParticipant(p) : undefined}
                  />
                </Group>
                <SimpleGrid cols={{ base: 1, sm: 2 }} mt="xs" spacing="xs">
                  {p.person.email && <Text size="sm" c="dimmed"><strong>Email:</strong> {p.person.email}</Text>}
                  {p.pendingSince !== undefined && <Text size="sm" c="dimmed"><strong>Pending Since:</strong> {p.pendingSince ? formatDateTime(p.pendingSince) : 'Unknown'}</Text>}
                </SimpleGrid>
              </Card>
            ))}
          </Stack>
        )}
      </Card>

      {/* Reserved places: held for the family to confirm; nothing is owed yet. */}
      {reservedParticipants.length > 0 && (
        <Card withBorder radius="md" padding="lg">
          <Title order={4} mb="md">Reserved Places ({reservedParticipants.length})</Title>
          <Stack gap="xs">
            {reservedParticipants.map(p => (
              <Card key={p.personId} withBorder radius="sm" padding="sm">
                <Group justify="space-between">
                  <Text fw={700} c="dimmed">{p.person.name || 'Unnamed'}{p.age !== undefined && <Text component="span" c="dimmed" size="sm"> ({ageLabel(p.age)})</Text>}</Text>
                  <Badge color="gray" variant="light">Reserved</Badge>
                </Group>
                {p.person.email && <Text size="sm" c="dimmed" mt="xs"><strong>Email:</strong> {p.person.email}</Text>}
              </Card>
            ))}
          </Stack>
        </Card>
      )}

      <Modal opened={confirmRemoveVolOpened} onClose={closeConfirmRemoveVol} title={<Text span fw={700} fz="lg">Remove Volunteer</Text>} centered>
        <Text mb="lg">Remove this volunteer?</Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={closeConfirmRemoveVol}>Cancel</Button>
          <Button color="red" onClick={confirmRemoveVolunteer}>Remove</Button>
        </Group>
      </Modal>

      {/* Hidden while the limits are asked about, so a cancel comes back to what was typed. */}
      <Modal opened={enrollTarget !== null && limitQuestion === null} onClose={() => setEnrollTarget(null)} title={<Text span fw={700} fz="lg">Enroll {enrollTarget?.name}</Text>} centered>
        <Stack>
          <Radio.Group label="What does this enrollment stand for?" value={basis} onChange={(v) => setBasis(v as Basis)} required>
            <Stack gap="xs" mt="xs">
              <Radio value="OUTSIDE_PAYMENT" label="Paid outside the store" description="A check or cash." />
              <Radio value="MATCHED_ORDER" label="Store order matched by hand" />
              <Radio value="COMP" label="No payment (comp)" />
            </Stack>
          </Radio.Group>
          {basis === 'MATCHED_ORDER' && (
            <TextInput
              required
              label="Store order id"
              description="The number at the end of the order's Shopify admin link."
              value={orderId}
              onChange={e => setOrderId(e.currentTarget.value)}
            />
          )}
          {basis === 'COMP' && (
            <Alert color="yellow" variant="light">This bypasses all payment.</Alert>
          )}
          <Textarea
            label="Note"
            description="Optional, such as a check number. It is kept in the audit log."
            value={enrollNote}
            onChange={e => setEnrollNote(e.currentTarget.value)}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setEnrollTarget(null)}>Cancel</Button>
            <Button onClick={doEnroll} disabled={saving || !basis || (basis === 'MATCHED_ORDER' && !/^\d+$/.test(orderId.trim()))} loading={saving}>Enroll</Button>
          </Group>
        </Stack>
      </Modal>

      <Modal opened={limitQuestion !== null} onClose={() => { if (!saving) setLimitQuestion(null); }} title={<Text span fw={700} fz="lg">Add {limitQuestion?.target.name} anyway?</Text>} centered>
        <Text mb="xs">Adding them skips {limitQuestion?.limits.length === 1 ? 'this limit' : 'these limits'}:</Text>
        <List mb="lg">
          {limitQuestion?.limits.map((l) => <List.Item key={l.code}>{l.message}</List.Item>)}
        </List>
        <Group justify="flex-end">
          <Button variant="default" disabled={saving} onClick={() => setLimitQuestion(null)}>Cancel</Button>
          <Button loading={saving} onClick={() => limitQuestion && enroll(limitQuestion.target, limitQuestion.fields, limitQuestion.limits)}>Add anyway</Button>
        </Group>
      </Modal>

      <Modal opened={pendingRemovePersonId !== null} onClose={cancelRemoveParticipant} title={<Text span fw={700} fz="lg">Remove Participant</Text>} centered>
        <Text mb="lg">Did this participant take part? A withdrawal keeps their enrollment as history; removing deletes it as if they never enrolled.</Text>
        {removeNeedsReason && (
          <Box mb="lg">
            <Textarea
              required
              label="Reason"
              description="A paid place needs the Board's written reason. It is kept in the audit log."
              value={removeReason}
              error={reasonTooLong && `The reason must be ${REMOVAL_REASON_MAX_LEN.toLocaleString()} characters or fewer.`}
              onChange={e => setRemoveReason(e.currentTarget.value)}
            />
            <LengthCount value={trimmedReason} max={REMOVAL_REASON_MAX_LEN} />
          </Box>
        )}
        <Group justify="flex-end">
          <Button variant="default" disabled={removing !== null} onClick={cancelRemoveParticipant}>Cancel</Button>
          <Button color="red" variant={pendingRemovePart?.status === 'ACTIVE' ? 'light' : 'filled'} loading={removing === 'remove'} disabled={removing !== null || removeBlocked} onClick={() => confirmRemoveParticipant('remove')}>Never took part: remove</Button>
          <Button color="red" variant={pendingRemovePart?.status === 'ACTIVE' ? 'filled' : 'light'} loading={removing === 'withdraw'} disabled={removing !== null || removeBlocked} onClick={() => confirmRemoveParticipant('withdraw')}>Withdrew: keep history</Button>
        </Group>
      </Modal>
    </Stack>
  );
}
