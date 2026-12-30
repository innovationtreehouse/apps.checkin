"use client";

import { useState } from "react";
import Link from "next/link";
import { Alert, Anchor, Badge, Card, Checkbox, Group, List, Stack, Table, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";
import { PageLoader } from "@/components/ui/PageLoader";
import { calculateAge, formatDateOnly } from "@/lib/time";
import { isKnownAdult, type AgeFacts } from "@/lib/programAge";
import { memberYearStarts } from "@/lib/programYear";
import { useOrgTime } from "@/components/TimezoneProvider";

type ProgramRef = { id: number; name: string };
type PersonRow = {
  id: number;
  name: string | null;
  dateOfBirth: string | null;
  ageToCome: AgeFacts["ageToCome"];
  household: { id: number; name: string | null } | null;
  programParticipants: { program: ProgramRef }[];
  programVolunteers: { program: ProgramRef }[];
  programsLed: ProgramRef[];
  programsAdministered: { program: ProgramRef }[];
  instancesLed: { program: ProgramRef }[];
};
type Payload = {
  BoardSettings: { orgMembershipYearBoundary: string | null } | null;
  Person: PersonRow[];
};

const personName = (p: PersonRow) => p.name || `Person #${p.id}`;
const householdName = (p: PersonRow) => p.household?.name || `Household #${p.household?.id ?? "?"}`;

/**
 * Each program the person is in, once, labeled with their parts in it. A place
 * alone needs no label.
 */
function programsOf(p: PersonRow): { id: number; label: string }[] {
  const programs = new Map<number, { name: string; parts: Set<string> }>();
  const add = (program: ProgramRef, part: string) => {
    const entry = programs.get(program.id) ?? { name: program.name, parts: new Set<string>() };
    entry.parts.add(part);
    programs.set(program.id, entry);
  };
  p.programParticipants.forEach((pp) => add(pp.program, "participant"));
  p.programsLed.forEach((program) => add(program, "leader"));
  p.programsAdministered.forEach((pa) => add(pa.program, "administrator"));
  p.instancesLed.forEach((run) => add(run.program, "run leader"));
  p.programVolunteers.forEach((pv) => add(pv.program, "volunteer"));
  return [...programs].map(([id, { name, parts }]) => {
    const label = [...parts].join(", ");
    return { id, label: label === "participant" ? name : `${name} (${label})` };
  });
}

/**
 * Membership Audit view: non-lead household members who are 18+ as of the current
 * member-year start and as of the next one, so the board can act on both the
 * standing adults and the ones aging in. Read-only.
 *
 * The endpoint ships dateOfBirth + the year boundary; both as-of ages are derived
 * here, because the security stripper drops computed fields from a response.
 */
export default function TurningEighteenPage() {
  const { data, error, reload } = useLoad<Payload>("/api/membership-audit/turning-18");
  const [inProgramOnly, setInProgramOnly] = useState(false);
  const { today } = useOrgTime();

  if (error) return <LoadError what="the roster" message={error} onRetry={reload} />;
  if (!data) return <PageLoader />;

  const boundary = data.BoardSettings?.orgMembershipYearBoundary;
  if (!boundary) {
    return (
      <Card withBorder radius="md" padding="lg">
        <Text c="dimmed">
          No membership-year start date is configured, so there is no boundary to judge
          ages against. Set it in Settings → Membership.
        </Text>
      </Card>
    );
  }

  const { current, next } = memberYearStarts(new Date(boundary), today());
  // A null dateOfBirth here never means age 26+: the endpoint only sends those
  // without the 25+ declaration. Unless recorded as an adult, they could be turning 18.
  const couldBeTurning18 = (p: PersonRow) => !p.dateOfBirth && !isKnownAdult(p, today());
  const unknownAge = (data.Person ?? []).filter(couldBeTurning18);
  const listed = (data.Person ?? []).filter((p) => !couldBeTurning18(p));
  const rows = listed
    .map((p) => ({
      ...p,
      programs: programsOf(p),
      ages: p.dateOfBirth
        ? { atCurrent: calculateAge(p.dateOfBirth, current), atNext: calculateAge(p.dateOfBirth, next) }
        : null,
    }))
    .filter((r) => !inProgramOnly || r.programs.length > 0);

  return (
    <Stack>
      <Card withBorder radius="md" padding="lg">
        <Text c="dimmed">
          Household members (excluding household leads) who are 18 or older as of{" "}
          <strong>{formatDateOnly(current)}</strong> — the current Membership Year — or as of{" "}
          <strong>{formatDateOnly(next)}</strong>, the next one. Someone 18 only in the
          &ldquo;next&rdquo; column ages in on that boundary. Read-only.
        </Text>
        <Text c="dimmed" mt="xs">
          Effectively an 18&ndash;25 list: a birthdate is dropped once someone turns 26, so
          nobody older has an age to judge. Their absence is not a signal. Someone recorded as
          an adult whose exact age is to come is listed without an age.
        </Text>
      </Card>

      {unknownAge.length > 0 && (
        <Alert color="yellow" variant="light" title="Ages we cannot judge">
          <Text size="sm">
            {unknownAge.length === 1
              ? "1 household member has no date of birth on file and is"
              : `${unknownAge.length} household members have no date of birth on file and are`}{" "}
            not marked 25 or over, so their age is unknown. They are missing from the table
            below and could be turning 18. The Board can&apos;t add a birthdate: ask a lead of their
            household to add it, or the person themselves if the household has no lead.
          </Text>
          <List size="sm" mt="xs" aria-label="People whose age is unknown">
            {unknownAge.map((p) => (
              <List.Item key={p.id}>
                <b>{personName(p)}</b>, {householdName(p)}
              </List.Item>
            ))}
          </List>
        </Alert>
      )}

      <Alert color="blue" variant="light" title="Why this differs from the agreement lists">
        <Text size="sm">
          This roster judges age <b>as of the Membership Year start</b>, because that is the cohort
          the board plans the year around. The individual-agreement lists on{" "}
          <Anchor component={Link} href="/membership-audit/compliance">Compliance</Anchor> judge
          age <b>as of today</b>, because a minor cannot be bound by their own signature. Both are
          right for their own purpose, so the two will not match: someone who turns 18 between
          today and the next Membership Year start is listed here now, and can appear there only
          once they turn 18. Turning 18 does not open an agreement by itself: one opens
          automatically only for someone who takes part in a program and whose household is an
          active Treehouse Member.
        </Text>
      </Alert>

      <Checkbox
        label="Hide those not in a program"
        checked={inProgramOnly}
        onChange={(e) => setInProgramOnly(e.currentTarget.checked)}
      />

      {rows.length === 0 ? (
        <Card withBorder radius="md" padding="xl" ta="center">
          <Text c="dimmed">
            {inProgramOnly && listed.length > 0
              ? "Nobody in this table is in a program."
              : "Nobody with a birthdate on file turns 18 by the next Membership Year."}
          </Text>
        </Card>
      ) : (
        <Table.ScrollContainer minWidth={700}>
          <Table striped highlightOnHover withTableBorder verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Household</Table.Th>
                <Table.Th>Date of birth</Table.Th>
                <Table.Th>Age {formatDateOnly(current)}</Table.Th>
                <Table.Th>Age {formatDateOnly(next)}</Table.Th>
                <Table.Th>Programs</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map((r) => (
                <Table.Tr key={r.id}>
                  <Table.Td fw={600}>{personName(r)}</Table.Td>
                  <Table.Td>{householdName(r)}</Table.Td>
                  {r.ages ? (
                    <>
                      <Table.Td>{formatDateOnly(r.dateOfBirth)}</Table.Td>
                      <Table.Td>
                        {r.ages.atCurrent >= 18 ? (
                          r.ages.atCurrent
                        ) : (
                          <Text span c="dimmed">{r.ages.atCurrent}</Text>
                        )}
                      </Table.Td>
                      <Table.Td>
                        <Group gap={6} wrap="nowrap">
                          {r.ages.atNext}
                          {r.ages.atCurrent < 18 && <Badge color="orange" variant="light">Turns 18</Badge>}
                        </Group>
                      </Table.Td>
                    </>
                  ) : (
                    <Table.Td colSpan={3}>Adult, exact age to come</Table.Td>
                  )}
                  <Table.Td>
                    {r.programs.length > 0 ? (
                      <Group gap={6}>
                        {r.programs.map((program) => (
                          <Badge key={program.id} variant="light">{program.label}</Badge>
                        ))}
                      </Group>
                    ) : (
                      <Text span c="dimmed">Not in a program</Text>
                    )}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </Stack>
  );
}
