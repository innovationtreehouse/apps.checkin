"use client";

import { useState } from 'react';
import { useSession } from 'next-auth/react';
import { errorMessage, showError, showSuccess } from '@checkin/component-ui';
import { Badge, Button, Group, Stack, Text, TextInput } from '@mantine/core';
import { api, useLoad } from '@/lib/api';
import { isValidEmail } from '@/lib/emergencyContacts/identity';
import { canSubmitReceipts } from '@/lib/volunteer';

interface OwnAddress {
  id: number;
  address: string;
  approvedAt: string | null;
}

/**
 * The signed-in person's extra addresses for emailing receipts, on their own edit form. One they
 * add waits until finance approves it from the first receipt mailed from it. Shown to receipt
 * submitters only: the server refuses anyone else's read, so the block does not ask for it.
 */
export default function ReceiptAddresses() {
  const submitter = canSubmitReceipts(useSession().data?.user);
  const own = useLoad<OwnAddress[]>(submitter ? '/household/mail-aliases' : null);
  const [address, setAddress] = useState('');
  const [addressError, setAddressError] = useState<string>();
  if (own.status === 403 || (own.data === null && !own.error)) return null;

  const add = async () => {
    if (!isValidEmail(address)) {
      setAddressError('Invalid email format');
      return;
    }
    try {
      await api('/api/household/mail-aliases', { method: 'POST', body: JSON.stringify({ address }) });
      setAddress('');
      showSuccess('Address added. Finance confirms it when your first receipt from it arrives.');
      own.reload();
    } catch (e) {
      showError(errorMessage(e));
    }
  };
  const remove = async (id: number) => {
    try {
      await api(`/api/household/mail-aliases/${id}`, { method: 'DELETE' });
      showSuccess('Address removed');
      own.reload();
    } catch (e) {
      showError(errorMessage(e));
    }
  };

  return (
    <Stack gap={4}>
      <Text size="xs" fw={500}>Other addresses you email receipts from</Text>
      {own.error && <Text size="xs" c="red">{own.error}</Text>}
      {(own.data ?? []).map((a) => (
        <Group key={a.id} gap="xs" wrap="nowrap">
          <Text size="xs" style={{ wordBreak: 'break-word' }}>{a.address}</Text>
          {a.approvedAt ? <Badge size="xs" color="green" variant="light">Confirmed</Badge> : <Badge size="xs" color="yellow" variant="light">Waiting for finance</Badge>}
          <Button type="button" size="compact-xs" variant="subtle" color="red" onClick={() => void remove(a.id)}>Remove</Button>
        </Group>
      ))}
      <Group gap="xs" align="end" wrap="nowrap">
        <TextInput size="xs" inputMode="email" aria-label="Add an address you email receipts from" placeholder="name@example.com" value={address} error={addressError} onChange={(e) => { setAddress(e.currentTarget.value); setAddressError(undefined); }} style={{ flex: 1 }} />
        <Button type="button" size="xs" variant="light" disabled={!address.trim()} onClick={() => void add()}>Add</Button>
      </Group>
    </Stack>
  );
}
