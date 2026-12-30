"use client";

import { useRouter } from 'next/navigation';
import { Alert, Badge, Button, Group, Text } from '@mantine/core';
import { formatDateOnly } from '@/lib/time';
import { isMembershipLapsed } from '@/lib/membership/lapsed';
import { useOrgTime } from '@/components/TimezoneProvider';
import type { OrgMembership } from './household';

const DATE_FORMAT: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'short', day: 'numeric' };

// A household with a renewal open, or an ACTIVE one that has lapsed, gets the
// "Renew now" nudge, which shows a lapsed household's valid-through date; a revoked
// household with none gets the join prompt, as does one that never joined; an ACTIVE
// member with nothing due gets the member badge. A staff account can't apply, so it
// gets no join prompt.
export default function MembershipStatusAlert({ orgMembership, renewalDue, validUntil, viewerIsLead, viewerIsStaff }: {
  orgMembership: OrgMembership | null | undefined;
  renewalDue: boolean;
  validUntil: string | null;
  viewerIsLead: boolean;
  viewerIsStaff: boolean;
}) {
  const router = useRouter();
  const today = useOrgTime().today();
  const lapsed = orgMembership?.status === 'ACTIVE' && isMembershipLapsed(validUntil, today);

  if (renewalDue || lapsed) {
    return (
      <Alert color="blue" mb="lg">
        <Group justify="space-between" align="center" wrap="wrap">
          <Group gap="xs" wrap="wrap">
            {lapsed && validUntil && (
              <Text c="red" fw={700}>Valid through {formatDateOnly(validUntil, DATE_FORMAT)} (lapsed)</Text>
            )}
            <Text c="dimmed">Renew your membership now!</Text>
          </Group>
          {viewerIsLead && <Button size="xs" fz={15} onClick={() => router.push('/membership')}>Renew!</Button>}
        </Group>
      </Alert>
    );
  }

  if (orgMembership?.status === 'ACTIVE') {
    return (
      <Alert mb="lg">
        <Group gap="xs" wrap="wrap">
          {/* memberSince is a calendar date at UTC midnight — getUTCFullYear, or a Jan 1 start reads as the prior year. */}
          <Text fw={600}>✓ Treehouse Member{orgMembership.memberSince ? ` since ${new Date(orgMembership.memberSince).getUTCFullYear()}` : ''}</Text>
          {validUntil && <Text c="dimmed">Valid through {formatDateOnly(validUntil, DATE_FORMAT)}</Text>}
          {orgMembership.isVolunteerFamily && <Badge variant="light">Volunteer-only family</Badge>}
        </Group>
      </Alert>
    );
  }

  if (viewerIsStaff) return null;

  return (
    <Alert color="blue" mb="lg">
      <Group justify="space-between" align="center" wrap="wrap">
        <Text c="dimmed">{orgMembership?.status === 'REVOKED' ? "Your household isn't a Treehouse Member." : "Your household isn't a Treehouse Member yet."}</Text>
        {viewerIsLead && <Button size="xs" fz={15} onClick={() => router.push('/membership')}>Join the Treehouse!</Button>}
      </Group>
    </Alert>
  );
}
