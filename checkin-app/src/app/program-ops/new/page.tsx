"use client";

import { Suspense, useState } from 'react';
import { NEW_PROGRAM_ROLES } from '@/lib/nav/sections/programOps';
import { useRouter, useSearchParams } from 'next/navigation';
import { Alert, Box, Button, Card, Checkbox, Group, NumberInput, SimpleGrid, Stack, Text, TextInput } from '@mantine/core';
import { errorMessage, HttpError, LoadError, showError, showWarning } from '@checkin/component-ui';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { api, useLoad } from '@/lib/api';
import { parsePrice, PRICE_INVALID, PROGRAM_PRICE_REQUIRED, programPriceRefusal } from '@/lib/programs/rules/programPrice';
import { parseProgramName } from '@/lib/programs/rules/programEdit';
import { PEOPLE_PICKER_LIMIT, peoplePickerUrl } from '@/lib/peopleSearch';
import { useRequireRole } from '@/hooks/useRequireRole';
import { AdminPageHeader } from '@/components/admin/AdminPageHeader';
import { EntityPicker } from '@/components/admin/EntityPicker';
import { useUnsavedGuard, shallowEqual } from '@/components/UnsavedChangesProvider';

import { PageLoader } from "@/components/ui/PageLoader";
import { ProgramYearField, YearBoundaryError, formYearsTouched, tooManyYears, useMembershipYearBoundary } from '../ProgramYearField';
type ParticipantOption = {
  id: number;
  name: string | null;
  email: string;
  leaderIneligibility?: string | null;
};

/** The fields of the program being copied that prefill the form. */
type CopySourceProgram = {
  id: number;
  name: string;
  leadMentorId: number;
  leadMentor: { name: string | null; email: string } | null;
  minAge: number | null;
  maxAge: number | null;
  maxParticipants: number | null;
  orgMemberOnly: boolean;
  publiclyVisible: boolean;
};

type FormValues = {
  name: string;
  startAt: string;
  endAt: string;
  minAge: string;
  maxAge: string;
  isFree: boolean;
  orgMemberPrice: string;
  nonOrgMemberPrice: string;
  maxParticipants: string;
  orgMemberOnly: boolean;
  publiclyVisible: boolean;
  leadMentorId: string;
};

const BLANK: FormValues = { name: "", startAt: "", endAt: "", minAge: "", maxAge: "", isFree: true, orgMemberPrice: "", nonOrgMemberPrice: "", maxParticipants: "50", orgMemberOnly: false, publiclyVisible: false, leadMentorId: "" };

// A copy starts with Free unticked and no prices, so the Board states the new price or ticks Free.
function copyValues(source: CopySourceProgram): FormValues {
  return {
    ...BLANK,
    name: source.name,
    minAge: source.minAge == null ? "" : String(source.minAge),
    maxAge: source.maxAge == null ? "" : String(source.maxAge),
    isFree: false,
    maxParticipants: source.maxParticipants == null ? "" : String(source.maxParticipants),
    orgMemberOnly: source.orgMemberOnly,
    publiclyVisible: source.publiclyVisible,
    leadMentorId: String(source.leadMentorId),
  };
}

export default function CreateProgramPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <CreateProgramLoader />
    </Suspense>
  );
}

function CreateProgramLoader() {
  const { user, ready, loading: authLoading } = useRequireRole(NEW_PROGRAM_ROLES, { redirectTo: '/program-ops/programs' });
  const copyFrom = useSearchParams().get('copyFrom');
  const { data: source, error, reload } = useLoad<CopySourceProgram>(ready && copyFrom ? `/api/programs/${encodeURIComponent(copyFrom)}` : null);

  if (authLoading) return <PageLoader />;
  if (!ready) return null;
  if (copyFrom && !source) {
    return error ? <LoadError what="the program to copy" message={error} onRetry={reload} /> : <PageLoader />;
  }
  return <CreateProgramForm key={source?.id ?? 'new'} isBoardMember={!!user?.isBoardMember} source={source ?? null} />;
}

function CreateProgramForm({ isBoardMember, source }: { isBoardMember: boolean; source: CopySourceProgram | null }) {
  const router = useRouter();
  const initial = source ? copyValues(source) : BLANK;

  const [name, setName] = useState(initial.name);
  const [nameTyped, setNameTyped] = useState(false);
  const [startAt, setStartAt] = useState(initial.startAt);
  const [endAt, setEndAt] = useState(initial.endAt);
  const [appliesToYear, setAppliesToYear] = useState<number | null>(null);
  const [minAge, setMinAge] = useState(initial.minAge);
  const [maxAge, setMaxAge] = useState(initial.maxAge);
  const [isFree, setIsFree] = useState(initial.isFree);
  const [orgMemberPrice, setOrgMemberPrice] = useState(initial.orgMemberPrice);
  const [nonOrgMemberPrice, setNonOrgMemberPrice] = useState(initial.nonOrgMemberPrice);
  const [maxParticipants, setMaxParticipants] = useState(initial.maxParticipants);
  const [orgMemberOnly, setMemberOnly] = useState(initial.orgMemberOnly);
  const [publiclyVisible, setPubliclyVisible] = useState(initial.publiclyVisible);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  // Set when the copy's volunteers include lapsed checks; the copy waits for the Board's acknowledgement.
  const [lapsedNotice, setLapsedNotice] = useState<string | null>(null);
  const [acknowledgeCheck, setAcknowledgeCheck] = useState(false);

  // Program Leader selection state (the EntityPicker owns the transient query/results)
  const [leadMentorId, setLeadMentorId] = useState(initial.leadMentorId);
  const [mentorSearch, setMentorSearch] = useState(source?.leadMentor ? `${source.leadMentor.name || 'Unnamed'} (${source.leadMentor.email})` : "");
  // End date before start date is invalid (ISO date strings compare lexically).
  const datesInvalid = Boolean(startAt && endAt && endAt < startAt);
  const yearBoundary = useMembershipYearBoundary(true);
  const years = formYearsTouched(yearBoundary.boundary, startAt, endAt);
  const crossing = years.length > 1;
  const yearMissing = crossing && (!isBoardMember || appliesToYear == null || !years.includes(appliesToYear) || tooManyYears(years));
  const orgMemberCents = parsePrice(orgMemberPrice) ?? null;
  const nonOrgMemberCents = orgMemberOnly ? null : parsePrice(nonOrgMemberPrice) ?? null;
  const priceRefusal = programPriceRefusal({ free: isFree, orgMemberCents, nonOrgMemberCents, orgMemberOnly });
  const parsedName = parseProgramName(name);
  // The year the save will measure the leader against, once the dates settle it.
  const programYear = !crossing ? years[0] : years.find((y) => y === appliesToYear);
  const leaderSearchUrl = (q: string) =>
    peoplePickerUrl(q, { filter: 'adults', position: 'leader', ...(programYear && { year: String(programYear) }) });
  // The picker's search also says why the copied leader can't be named; if it fails, the save decides.
  const { data: copiedLeader } = useLoad<{ people?: ParticipantOption[] }>(source ? leaderSearchUrl(String(source.leadMentorId)) : null);
  const leaderRefusal = leadMentorId === initial.leadMentorId
    ? copiedLeader?.people?.find((p) => p.id === source?.leadMentorId)?.leaderIneligibility
    : null;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!parsedName.ok || datesInvalid || priceRefusal || leaderRefusal) return;

    setSaving(true);

    try {
      const data = await api<{ program: { id: number }; copyNotice?: string; warning?: string }>('/api/programs', {
        method: 'POST',
        body: JSON.stringify({
          ...(source && { copyFromProgramId: source.id, acknowledgeCheck }),
          free: isFree,
          name,
          startAt,
          endAt,
          ...(crossing && { appliesToYear }),
          orgMemberOnly,
          publiclyVisible: orgMemberOnly && publiclyVisible,
          minAge: minAge ? parseInt(minAge) : null,
          maxAge: maxAge ? parseInt(maxAge) : null,
          orgMemberPrice: (!isFree && orgMemberPrice) ? orgMemberPrice : null,
          nonOrgMemberPrice: (!isFree && !orgMemberOnly && nonOrgMemberPrice) ? nonOrgMemberPrice : null,
          maxParticipants: parseInt(maxParticipants),
          leadMentorId: leadMentorId ? parseInt(leadMentorId) : null
        })
      });
      setSubmitted(true); // clear unsaved-changes guard before redirect
      if (data.copyNotice) showWarning(data.copyNotice, { title: "Program copied" });
      if (data.warning) showWarning(data.warning, { title: "Program created" });
      router.push(`/program-ops/programs/${data.program.id}`);
    } catch (e) {
      setSaving(false);
      if (source && e instanceof HttpError && e.code === CHECK_ACKNOWLEDGEMENT_CODE && !acknowledgeCheck) {
        setLapsedNotice(e.message);
        return;
      }
      showError(errorMessage(e), { title: source ? "Couldn't copy program" : "Couldn't create program" });
    }
  };

  // Dirty = any field changed from the form's starting values.
  const isDirty =
    !submitted &&
    !shallowEqual(
      initial,
      { name, startAt, endAt, minAge, maxAge, isFree, orgMemberPrice, nonOrgMemberPrice, maxParticipants, orgMemberOnly, publiclyVisible, leadMentorId },
    );
  useUnsavedGuard(isDirty);

  return (
    <Box pb="md">
      <Card withBorder radius="md" padding="lg">
        <AdminPageHeader title={source ? "Copy Program" : "Create Program"} mb="md" />

        {source ? (
          <Text c="dimmed" mb="lg">
            Copying {source.name}. Its leader, volunteers, age range, capacity and visibility carry over; enrollments, events and the store listing do not.
            Set the new dates and price.
          </Text>
        ) : (
          <Text c="dimmed" mb="lg">
            Create a new program. You can configure the roster and schedule events later.
          </Text>
        )}

        <form onSubmit={handleCreate}>
          <Stack>
            <TextInput
              label="Program Name"
              required
              value={name}
              onChange={(e) => { setName(e.currentTarget.value); setNameTyped(true); }}
              error={nameTyped && !parsedName.ok ? parsedName.message : undefined}
              placeholder="e.g. FRC Robotics 2026"
            />

            {/* Program Leader Selector */}
            <EntityPicker<ParticipantOption>
              label="Program Leader"
              required
              description="The program leader will be able to manage this program's roster and events."
              placeholder="Search by name, email, or ID..."
              selectedId={leadMentorId || null}
              selectedLabel={mentorSearch}
              search={(q) => api<{ people?: ParticipantOption[] }>(leaderSearchUrl(q))
                .then((data) => data.people ?? [])}
              getOptionLabel={(p) => p.name || 'Unnamed'}
              getOptionDescription={(p) => p.email}
              getOptionDisabledReason={(p) => p.leaderIneligibility ?? null}
              limit={PEOPLE_PICKER_LIMIT}
              onSelect={(p) => { setLeadMentorId(p.id.toString()); setMentorSearch(`${p.name || 'Unnamed'} (${p.email})`); }}
              onClear={() => { setLeadMentorId(""); setMentorSearch(""); }}
            />
            {leaderRefusal && <Text size="sm" c="red">{leaderRefusal}</Text>}

            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              <NumberInput label="Min Age (Optional)" value={minAge} onChange={(v) => setMinAge(String(v))} min={0} max={25} />
              <NumberInput label="Max Age (Optional)" value={maxAge} onChange={(v) => setMaxAge(String(v))} min={0} max={25} />
            </SimpleGrid>

            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              <TextInput
                type="date"
                label="Start Date"
                required
                value={startAt}
                onChange={(e) => setStartAt(e.currentTarget.value)}
                error={datesInvalid}
                styles={datesInvalid ? { input: { color: 'var(--mantine-color-red-7)' } } : undefined}
              />
              <TextInput
                type="date"
                label="End Date"
                required
                value={endAt}
                onChange={(e) => setEndAt(e.currentTarget.value)}
                error={datesInvalid ? 'End date must be on or after start date.' : false}
                styles={datesInvalid ? { input: { color: 'var(--mantine-color-red-7)' } } : undefined}
              />
            </SimpleGrid>

            <ProgramYearField years={years} value={appliesToYear} onChange={setAppliesToYear} canEdit={isBoardMember} />
            <YearBoundaryError load={yearBoundary} />

            <Card withBorder radius="md" padding="md">
              <Checkbox
                checked={isFree}
                onChange={(e) => {
                  setIsFree(e.currentTarget.checked);
                  if (e.currentTarget.checked) {
                    setOrgMemberPrice("");
                    setNonOrgMemberPrice("");
                  }
                }}
                label="This is a free program"
              />
            </Card>

            {!isFree && (
              <>
                {/* Trimming leading zeros on blur would blank a typed 0, which is a price. */}
                <SimpleGrid cols={{ base: 1, sm: orgMemberOnly ? 1 : 2 }}>
                  <NumberInput label="Treehouse Member Price ($)" value={orgMemberPrice} onChange={(v) => setOrgMemberPrice(String(v))} min={0} clampBehavior="none" error={Number.isNaN(orgMemberCents) && PRICE_INVALID} placeholder="0" trimLeadingZeroesOnBlur={false} />
                  {!orgMemberOnly && (
                    <NumberInput label="Full Price ($)" value={nonOrgMemberPrice} onChange={(v) => setNonOrgMemberPrice(String(v))} min={0} clampBehavior="none" error={Number.isNaN(nonOrgMemberCents) && PRICE_INVALID} placeholder="0" trimLeadingZeroesOnBlur={false} />
                  )}
                </SimpleGrid>
                <Text size="xs" c="dimmed">Setting a price automatically creates a checkout flow on Shopify.</Text>
                {priceRefusal === PROGRAM_PRICE_REQUIRED && (
                  <Text size="sm" c="red">Set the Treehouse Member{orgMemberOnly ? '' : ' and full'} price, or mark the program free.</Text>
                )}
                {!orgMemberOnly && Number(orgMemberPrice) > Number(nonOrgMemberPrice) && (
                  <Alert color="yellow" variant="light">⚠️ Treehouse Member price is higher than full price.</Alert>
                )}
              </>
            )}

            <NumberInput
              label="Max Participants"
              required
              value={maxParticipants}
              onChange={(v) => setMaxParticipants(String(v))}
              min={1}
              description="Sets the inventory limit on Shopify."
            />

            <Checkbox
              checked={orgMemberOnly}
              onChange={(e) => setMemberOnly(e.currentTarget.checked)}
              label="Treehouse Members-Only Program"
              description="If checked, only Treehouse Members can enroll."
            />

            {orgMemberOnly && (
              <Checkbox
                ml="lg"
                checked={publiclyVisible}
                onChange={(e) => setPubliclyVisible(e.currentTarget.checked)}
                label="Show to everyone"
                description="List this Treehouse Members-only program publicly so everyone can see it. Only Treehouse Members can enroll."
              />
            )}

            {lapsedNotice && (
              <Alert color="yellow" variant="light">
                <Checkbox
                  checked={acknowledgeCheck}
                  onChange={(e) => setAcknowledgeCheck(e.currentTarget.checked)}
                  label="Copy these volunteers anyway"
                  description={lapsedNotice}
                />
              </Alert>
            )}

            <Group justify="flex-end">
              <Button type="submit" disabled={saving || (!!lapsedNotice && !acknowledgeCheck) || !parsedName.ok || !leadMentorId || !!leaderRefusal || !startAt || !endAt || !maxParticipants || datesInvalid || yearMissing || !!priceRefusal} loading={saving}>
                {source ? "Copy Program" : "Create Program"}
              </Button>
            </Group>
          </Stack>
        </form>
      </Card>
    </Box>
  );
}
