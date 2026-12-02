"use client";

import { Badge, Card, Group, Stack, Text, Title } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";

/** One entry on the needs-to-re-sign list (GET /api/membership-audit/agreement-resign). */
export interface AgreementResignRow {
  kind: "HOUSEHOLD" | "PERSON";
  householdId: number;
  householdName: string | null;
  personId: number | null;
  personName: string | null;
  signedVersion: number | null;
  minimumVersion: number;
  requestOpen: boolean;
}

/**
 * Households and adults asked to re-sign the membership agreement now, after the Board
 * adopted a version with "re-sign now". Hidden while nobody owes one.
 */
export function AgreementResignSection() {
  const { data, error, reload } = useLoad<{ rows?: AgreementResignRow[] }>("/api/membership-audit/agreement-resign");
  if (error) return <LoadError what="the needs-to-re-sign list" message={error} onRetry={reload} />;
  const rows = data?.rows ?? [];
  if (rows.length === 0) return null;
  return (
    <Stack gap="sm" id="agreement-resign">
      <Title order={4}>Needs to re-sign the membership agreement</Title>
      <Text c="dimmed" size="sm">
        The Board adopted a version of the membership agreement and asked for signatures now. A household lead signs for
        the household; an adult who signs their own agreement signs again. Nothing is blocked; follow up in person.
      </Text>
      {rows.map((r) => (
        <Card key={`${r.kind}-${r.personId ?? r.householdId}`} withBorder radius="md" padding="lg">
          <Group justify="space-between" wrap="wrap">
            <div>
              <Text fw={600} fz="lg">{r.kind === "HOUSEHOLD" ? r.householdName ?? `Household #${r.householdId}` : r.personName ?? `Person #${r.personId}`}</Text>
              <Text size="sm" c="dimmed">
                {r.kind === "HOUSEHOLD" ? "A lead signs for the household" : `Own agreement · ${r.householdName ?? `Household #${r.householdId}`}`}
                {" · "}
                {r.signedVersion === null ? "No recorded version" : `Signed version ${r.signedVersion}`} · Needs version {r.minimumVersion} or later
              </Text>
            </div>
            <Badge color={r.requestOpen ? "blue" : "orange"} variant="light">
              {r.requestOpen ? "Waiting for signature" : "No agreement open"}
            </Badge>
          </Group>
        </Card>
      ))}
    </Stack>
  );
}
