"use client";

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button, Checkbox, Group, Modal, Stack, Text, TextInput } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { modals } from '@mantine/modals';
import { errorMessage, HttpError, showError, showSuccess, showWarning } from '@checkin/component-ui';
import { api } from '@/lib/api';
import { CHECK_ACKNOWLEDGEMENT_CODE } from '@/lib/membership/positionCheckCode';
import { parsePrice, PRICE_INVALID, programPriceRefusal, PROGRAM_PRICE_REQUIRED } from '@/lib/programs/rules/programPrice';
import { parseProgramName } from '@/lib/programs/rules/programEdit';
import { ProgramYearField, YearBoundaryError, formYearRefusal, formYearsTouched, useMembershipYearBoundary } from '../../ProgramYearField';
import type { ProgramDetail } from './page';

/**
 * "Start next run": the Board creates the run that follows this one, with its own
 * dates and price, copying the rest and linking the two.
 */
export function StartNextRunButton({ program, isBoardMember }: { program: ProgramDetail; isBoardMember: boolean }) {
  const router = useRouter();
  const [opened, { open, close }] = useDisclosure(false);
  const [name, setName] = useState(program.name);
  const [startAt, setStartAt] = useState('');
  const [endAt, setEndAt] = useState('');
  const [free, setFree] = useState(false);
  const [orgMemberPrice, setOrgMemberPrice] = useState('');
  const [nonOrgMemberPrice, setNonOrgMemberPrice] = useState('');
  // A blank price is named only once a submit finds it; a bad one as it is typed.
  const [priceTried, setPriceTried] = useState(false);
  const [appliesToYear, setAppliesToYear] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  // Dates that cross the membership year boundary take the year from the budget approval; only the Board states it.
  const yearBoundary = useMembershipYearBoundary(opened);
  const years = formYearsTouched(yearBoundary.boundary, startAt, endAt);
  const crossing = years.length > 1;
  const yearRefusal = formYearRefusal(yearBoundary.boundary, startAt, endAt, { supplied: crossing ? appliesToYear : null, current: null, isBoardMember });
  const parsedName = parseProgramName(name);
  const nameRefusal = parsedName.ok ? undefined : parsedName.message;

  const orgMemberCents = free ? null : parsePrice(orgMemberPrice) ?? null;
  const nonOrgMemberCents = free || program.orgMemberOnly ? null : parsePrice(nonOrgMemberPrice) ?? null;
  const priceRefusal = programPriceRefusal({ free, orgMemberCents, nonOrgMemberCents, orgMemberOnly: program.orgMemberOnly });
  const priceError = (cents: number | null) =>
    Number.isNaN(cents) ? PRICE_INVALID : priceTried && cents === null ? PROGRAM_PRICE_REQUIRED : undefined;

  const submit = async (acknowledgeCheck = false) => {
    if (nameRefusal || yearRefusal || priceRefusal) {
      setPriceTried(true);
      return;
    }
    setSaving(true);
    try {
      const created = await api<{ programId: number; notice: string | null }>(`/api/programs/${program.id}/next-run`, {
        method: 'POST',
        body: JSON.stringify({
          name, startAt, endAt, free,
          ...(crossing && { appliesToYear }),
          orgMemberPrice: free ? null : orgMemberPrice || null,
          nonOrgMemberPrice: free || program.orgMemberOnly ? null : nonOrgMemberPrice || null,
          acknowledgeCheck,
        }),
      });
      showSuccess('Next run created.');
      if (created.notice) showWarning(created.notice);
      close();
      router.push(`/program-ops/programs/${created.programId}`);
    } catch (e) {
      if (e instanceof HttpError && e.code === CHECK_ACKNOWLEDGEMENT_CODE && !acknowledgeCheck) {
        modals.openConfirmModal({
          title: "Some staff aren't current on a background check",
          children: <Text size="sm">{e.message}</Text>,
          labels: { confirm: 'Copy anyway', cancel: 'Cancel' },
          onConfirm: () => void submit(true),
        });
      } else {
        showError(errorMessage(e));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Button variant="light" onClick={open}>Start next run</Button>
      <Modal opened={opened} onClose={close} title={<Text span fw={700} fz="lg">Start the next run of {program.name}</Text>} centered>
        <Stack>
          <Text size="sm" c="dimmed">
            The new run copies this one&apos;s settings and staff, and its participants can be carried over.
            Runs in the same membership year need different names.
          </Text>
          <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} error={nameRefusal} required />
          <Group grow>
            <TextInput type="date" label="Start date" value={startAt} onChange={(e) => setStartAt(e.currentTarget.value)} required />
            <TextInput type="date" label="End date" value={endAt} onChange={(e) => setEndAt(e.currentTarget.value)} required />
          </Group>
          {crossing && <ProgramYearField years={years} value={appliesToYear} onChange={setAppliesToYear} canEdit={isBoardMember} error={yearRefusal} />}
          <YearBoundaryError load={yearBoundary} />
          <Checkbox label="Free" checked={free} onChange={(e) => setFree(e.currentTarget.checked)} />
          {!free && (
            <Group grow>
              <TextInput label="Treehouse Member price ($)" value={orgMemberPrice} onChange={(e) => setOrgMemberPrice(e.currentTarget.value)} error={priceError(orgMemberCents)} required />
              {!program.orgMemberOnly && <TextInput label="Full price ($)" value={nonOrgMemberPrice} onChange={(e) => setNonOrgMemberPrice(e.currentTarget.value)} error={priceError(nonOrgMemberCents)} required />}
            </Group>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>Cancel</Button>
            <Button onClick={() => void submit()} loading={saving}>Create next run</Button>
          </Group>
        </Stack>
      </Modal>
    </>
  );
}
