"use client";

import Link from "next/link";
import { Anchor, Badge, Card, Center, Group, Loader, Stack, Text, Title } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";
import { useOrgTime } from "@/components/TimezoneProvider";
import { driftClass, onProblems, type DriftTier } from "@/lib/lifecycleDriftClasses";
import { applicationHref } from "@/app/membership-ops/applications/ApplicationCard";

// Mirrors withApplications over withAcknowledgements in lib/lifecycleDrift.ts (dates arrive JSON-serialized).
type LifecycleViolation = {
  model: "OrgMembershipProcess" | "MembershipPayment" | "PaymentPlanRequest";
  key: string;
  status: string;
  invariant: string;
  tier: DriftTier;
  title: string;
  applications: { id: number; household: string | null }[];
  acknowledgement: { by: string; at: string; note: string | null } | null;
};

/** The tiers listed below the findings that need a human, each with its heading and what it means. */
const LISTED: { tier: DriftTier; heading: string; meaning: string }[] = [
  { tier: "accepted", heading: "Accepted", meaning: "Decided quirks: listed, never counted, not healed." },
  { tier: "known", heading: "Known", meaning: "Gaps a later release closes: listed, never counted, not healed." },
  { tier: "info", heading: "For information", meaning: "Nothing to do." },
];

function ViolationCard({ v }: { v: LifecycleViolation }) {
  const { formatDateTime } = useOrgTime();
  const color = v.acknowledgement || !onProblems(v.tier) ? "gray" : "red";
  const action = driftClass(v.invariant)?.action;
  return (
    <Card withBorder radius="md" padding="md" opacity={v.acknowledgement ? 0.6 : 1}>
      <Group gap="xs" wrap="wrap">
        <Badge color={color}>{v.invariant}</Badge>
        <Badge color="gray" variant="light">{v.model}</Badge>
        <Text size="sm">{v.key}</Text>
        <Text size="xs" c="dimmed">status {v.status}</Text>
      </Group>
      {v.title !== v.invariant && <Text size="sm" mt={4}>{v.title}</Text>}
      {action && <Text size="sm" c="dimmed" mt={4}>{action}</Text>}
      {v.applications.length > 0 && (
        <Group gap="md" mt={4} wrap="wrap">
          {v.applications.map((a) => (
            <Anchor key={a.id} component={Link} href={applicationHref(a.id)} size="sm">
              {a.household ?? "Household not found"}: application #{a.id}
            </Anchor>
          ))}
        </Group>
      )}
      {v.acknowledgement && (
        <Text size="xs" c="dimmed" mt={4}>
          Acknowledged by {v.acknowledgement.by} on {formatDateTime(v.acknowledgement.at, { dateStyle: "medium", timeStyle: "short" })}
          {v.acknowledgement.note ? `: ${v.acknowledgement.note}` : ""}
        </Text>
      )}
    </Card>
  );
}

const cardKey = (v: LifecycleViolation) => `${v.model}:${v.key}:${v.invariant}`;

/**
 * System Status "Lifecycle" panel: read-only view of the current findings across
 * the membership machine and the application tracks, from the same scan the
 * reconciler cron uses. Findings that need a human come first, with how many the
 * next status release waits on; accepted, known and information-only findings
 * follow under their own headings. A row dismissed on the Problems list stays
 * here, greyed, with who dismissed it, when, and their note.
 */
export function LifecycleDriftPanel() {
  const { data, error, reload } = useLoad<{ violations: LifecycleViolation[]; scanned: number }>("/api/system-status/lifecycle");

  if (error) return <LoadError what="lifecycle status" message={error} onRetry={reload} />;
  if (!data) {
    return (
      <Center mih="30vh">
        <Loader />
      </Center>
    );
  }
  const { violations, scanned } = data;
  const needHuman = violations.filter((v) => onProblems(v.tier));
  const gateItems = needHuman.filter((v) => v.tier === "gate").length;
  const listedCount = violations.length - needHuman.length;

  return (
    <Stack>
      {needHuman.length === 0 ? (
        <Card withBorder radius="md" padding="lg">
          <Text c="green">
            {listedCount === 0
              ? "● No off-diagram rows — every application validates clean."
              : `● Nothing needs a human. The ${listedCount} finding(s) below are listed for reading and are not counted.`}
          </Text>
          <Text size="sm" c="dimmed" mt="xs">
            Scanned {scanned} applications against the state-machine invariants and the application tracks.
            The nightly reconciler heals what a missed write left out of step and reports the rest here.
          </Text>
        </Card>
      ) : (
        <>
          <Text size="sm" c="dimmed">
            {needHuman.length} off-diagram of {scanned} scanned, {gateItems} of them holding back the next status release.
          </Text>
          {needHuman.map((v) => <ViolationCard key={cardKey(v)} v={v} />)}
        </>
      )}
      {LISTED.map(({ tier, heading, meaning }) => {
        const rows = violations.filter((v) => v.tier === tier);
        if (rows.length === 0) return null;
        return (
          <Stack key={tier} gap="xs">
            <Title order={5}>{heading} ({rows.length})</Title>
            <Text size="sm" c="dimmed">{meaning}</Text>
            {rows.map((v) => <ViolationCard key={cardKey(v)} v={v} />)}
          </Stack>
        );
      })}
    </Stack>
  );
}
