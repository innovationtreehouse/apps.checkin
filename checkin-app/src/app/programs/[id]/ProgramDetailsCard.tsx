"use client";

import { Anchor, Card, Divider, Stack, Text, Title } from '@mantine/core';
import { formatDateOnly } from '@/lib/time';
import { formatCents } from '@checkin/money';
import { GiveUpPlace } from './GiveUpPlace';
import type { ProgramDetail } from './useProgramEnrollment';

/** The program's dates, enrollment state, eligibility, the household's enrollments and prices. */
export default function ProgramDetailsCard({ program, ageRange, enrolledCount, isFull, myEnrolled, seesPayment, isClosed, hasEnded, onPayNow, onChanged }: {
  program: ProgramDetail;
  ageRange: string | null;
  enrolledCount: number;
  isFull: boolean;
  myEnrolled: { personId: number; name: string; canGiveUp: boolean; unpaid: boolean; reserved: boolean; leadMustPay?: boolean }[];
  seesPayment: boolean;
  isClosed: boolean;
  hasEnded: boolean;
  onPayNow: () => void;
  onChanged: () => Promise<void>;
}) {
  // Nobody outside a membership can enroll in a members-only program, whatever price is stored.
  const nonOrgMemberPriceCents = program.orgMemberOnly ? null : program.nonOrgMemberPriceCents;
  return (
    <Card withBorder radius="md" padding="lg" mb="lg">
      <Title order={4} c="dimmed" mb="md">Details</Title>
      <Stack gap="sm">
        {program.leadMentor && (
          <Text><strong>Program Leader:</strong> {program.leadMentor.name || 'Unnamed'}</Text>
        )}
        <Text><strong>Starts:</strong> {formatDateOnly(program.startAt)}</Text>
        <Text><strong>Ends:</strong> {formatDateOnly(program.endAt)}</Text>
        <Text>
          <strong>Enrollment:</strong>{' '}
          {isClosed ? <Text component="span" c="red">Closed</Text> :
            program.enrollmentStatus === 'OPEN' ? <Text component="span" c="green">Open</Text> :
              program.enrollmentStatus === 'WHITELIST' ? <Text component="span" c="yellow">Invite Only</Text> :
                program.enrollmentStatus}
        </Text>
        {(ageRange || program.maxParticipants != null || program.orgMemberOnly) && (
          <>
            <Divider />
            {ageRange && <Text><strong>Age:</strong> {ageRange}</Text>}
            {program.maxParticipants != null && (
              <Text>
                <strong>Capacity:</strong> {enrolledCount}/{program.maxParticipants}
                {isFull && <Text component="span" c="red"> (Full)</Text>}
              </Text>
            )}
            {program.orgMemberOnly && <Text><strong>Eligibility:</strong> Treehouse Members only</Text>}
          </>
        )}
        {myEnrolled.length > 0 && seesPayment && (
          <>
            <Divider />
            <Text><strong>Already enrolled from your household:</strong></Text>
            {myEnrolled.map((m) => (
              <Text key={m.personId} component="div" size="sm" c={m.unpaid || m.reserved ? 'yellow' : 'green'} ml="sm">
                {m.name} — {m.reserved ? 'Reserved, not yet confirmed' : m.unpaid ? 'Enrolled, not paid yet' : 'Enrolled'}
                {m.unpaid && (hasEnded
                  ? m.leadMustPay ? <>. This program has ended. A household lead must pay for this place, and can ask the board how.</>
                    : m.leadMustPay === false ? <>. This program has ended; ask the board about payment.</>
                    : <>. This program has ended.</>
                  : m.leadMustPay ? <>. A household lead must pay for this place.</>
                  : m.leadMustPay === false && <>{' '}<Anchor component="button" size="sm" onClick={onPayNow}>Pay now</Anchor></>
                )}
                {m.canGiveUp && <>{' '}<GiveUpPlace programId={program.id} personId={m.personId} name={m.name} onChanged={onChanged} /></>}
              </Text>
            ))}
          </>
        )}
        {(program.orgMemberPriceCents !== null || nonOrgMemberPriceCents !== null) && (
          <>
            <Divider />
            {program.orgMemberPriceCents !== null && <Text><strong>Treehouse Member Price:</strong> {formatCents(program.orgMemberPriceCents)}</Text>}
            {nonOrgMemberPriceCents !== null && <Text><strong>Full Price:</strong> {formatCents(nonOrgMemberPriceCents)}</Text>}
            {(!program.orgMemberPriceCents && !nonOrgMemberPriceCents) && <Text><strong>Cost:</strong> Free</Text>}
          </>
        )}
      </Stack>
    </Card>
  );
}
