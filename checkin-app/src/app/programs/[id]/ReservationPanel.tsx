"use client";

import { useState } from 'react';
import { Button, Card, Group, Stack, Text, Title } from '@mantine/core';
import { modals } from '@mantine/modals';
import { errorMessage, showError, showSuccess } from '@checkin/component-ui';
import { formatCents } from '@checkin/money';
import { api } from '@/lib/api';
import { isFreeProgram } from '@/lib/programs/freePlace';
import { formatDateOnly } from '@/lib/time';

/**
 * `canAct`: the viewer is the person, an adult, or an adult lead of their household.
 * `leadMustPay`: the place is the viewer's own, and a household lead must pay for it; undefined until known.
 */
export type ReservedPlace = { personId: number; name: string; canAct: boolean; leadMustPay: boolean | undefined };

/**
 * The household's reserved places on this run: each confirmed (and from then on
 * owed like any claim) or declined by the person, if an adult, or a household lead.
 * `memberPlaceFree`: the household gets a $0 member price, so it owes nothing.
 */
export function ReservationPanel({ programId, places, deadline, orgMemberPriceCents, nonOrgMemberPriceCents, memberPlaceFree, onChanged }: {
  programId: number;
  places: ReservedPlace[];
  deadline: string | null;
  orgMemberPriceCents: number | null;
  nonOrgMemberPriceCents: number | null;
  memberPlaceFree: boolean;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  if (places.length === 0) return null;
  const free = memberPlaceFree || isFreeProgram({ orgMemberPriceCents, nonOrgMemberPriceCents });
  const confirmingMeans = places.some((p) => p.leadMustPay) ? 'a household lead will pay for the place'
    : places.some((p) => p.leadMustPay === undefined) ? 'the place must be paid for'
    : 'you will pay for the place';

  const act = async (place: ReservedPlace, action: 'confirm' | 'decline') => {
    setBusy(place.personId);
    try {
      await api(`/api/programs/${programId}/reservations/${place.personId}/${action}`, { method: 'POST' });
      showSuccess(action === 'confirm'
        ? `${place.name}'s place is confirmed.${free ? '' : place.leadMustPay ? ' A household lead needs to pay for it.' : place.leadMustPay === undefined ? ' It still needs to be paid for.' : ' Pay for it from this page.'}`
        : `${place.name}'s place is declined.`);
      await onChanged();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const decline = (place: ReservedPlace) => modals.openConfirmModal({
    title: `Decline ${place.name}'s place?`,
    children: <Text size="sm">The place is given up at once and may go to someone else.</Text>,
    labels: { confirm: 'Decline', cancel: 'Keep it' },
    confirmProps: { color: 'red' },
    onConfirm: () => void act(place, 'decline'),
  });

  return (
    <Card withBorder radius="md" padding="lg" mb="lg">
      <Title order={4} mb="xs">Reserved for your household</Title>
      <Text size="sm" mb="sm">
        {deadline ? <>Confirm by <strong>{formatDateOnly(deadline)}</strong>, or the place is released. </> : null}
        {memberPlaceFree ? 'This run is free for your household as Treehouse Members.' : free ? 'This run is free.' : <>Confirming means {confirmingMeans}{orgMemberPriceCents !== null && <>: {formatCents(orgMemberPriceCents)} for Treehouse Members</>}{nonOrgMemberPriceCents !== null && <>, {formatCents(nonOrgMemberPriceCents)} full price</>}.</>}
      </Text>
      <Stack gap="xs">
        {places.map((place) => (
          <Group key={place.personId} justify="space-between" wrap="wrap">
            <Text fw={600}>{place.name}</Text>
            {place.canAct ? (
              <Group gap="xs">
                <Button size="xs" loading={busy === place.personId} onClick={() => void act(place, 'confirm')}>Confirm</Button>
                <Button size="xs" variant="default" color="red" disabled={busy === place.personId} onClick={() => decline(place)}>Decline</Button>
              </Group>
            ) : (
              <Text size="sm" c="dimmed">The person, if an adult, or a lead of your household confirms or declines this place.</Text>
            )}
          </Group>
        ))}
      </Stack>
    </Card>
  );
}
