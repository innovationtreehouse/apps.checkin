"use client";

import { useState } from "react";
import { Badge, Button, Group, Stack, Text, Title } from "@mantine/core";
import { modals } from "@mantine/modals";
import { useSession } from "next-auth/react";
import { errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { sharesHousehold } from "@/lib/conflictOfInterest";
import { ComplianceCard } from "./ComplianceCard";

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
  processId: number | null;
}

const rowName = (r: AgreementResignRow) =>
  r.kind === "HOUSEHOLD" ? r.householdName ?? `Household #${r.householdId}` : r.personName ?? `Person #${r.personId}`;

/**
 * Households and adults asked to re-sign the membership agreement now, after the Board
 * adopted a version with "re-sign now". Hidden while nobody owes one.
 */
export function AgreementResignSection() {
  const { data, error, reload } = useLoad<{ rows?: AgreementResignRow[] }>("/api/membership-audit/agreement-resign");
  const { data: session } = useSession();
  const [busyId, setBusyId] = useState<number | null>(null);

  // Same action as "Confirm contract signed" on Applications: records the current version, marked as recorded by the Board.
  const recordPaper = async (processId: number) => {
    setBusyId(processId);
    try {
      await api("/api/membership-ops/applications/external", { method: "POST", body: JSON.stringify({ processId, action: "mark-contract" }) });
      showSuccess("Paper signature recorded.");
      reload();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };
  const confirmRecordPaper = (r: AgreementResignRow, processId: number) =>
    modals.openConfirmModal({
      title: "Record a paper signature?",
      children: (
        <Text size="sm">
          Record that <strong>{rowName(r)}</strong> signed the membership agreement outside the e-signature service. It is
          recorded at the current version, marked as recorded by the Board, and the open signing request closes.
        </Text>
      ),
      labels: { confirm: "Record paper signature", cancel: "Cancel" },
      onConfirm: () => void recordPaper(processId),
    });

  if (error) return <LoadError what="the needs-to-re-sign list" message={error} onRetry={reload} />;
  const rows = data?.rows ?? [];
  if (rows.length === 0) return null;
  return (
    <Stack gap="sm" id="agreement-resign">
      <Title order={4}>Needs to re-sign the membership agreement</Title>
      <Text c="dimmed" size="sm">
        The Board adopted a version of the membership agreement and asked for signatures now. A household lead signs for
        the household; an adult who signs their own agreement signs again. Nothing is blocked; follow up in person, and record a signature given on paper here.
      </Text>
      {rows.map((r) => {
        const own = sharesHousehold(session?.user?.householdId, r.householdId);
        const { processId } = r;
        return (
          <ComplianceCard
            key={`${r.kind}-${r.personId ?? r.householdId}`}
            name={rowName(r)}
            aside={
              <Group gap="xs">
                <Badge color={r.requestOpen ? "blue" : "orange"} variant="light">
                  {r.requestOpen ? "Waiting for signature" : "No agreement open"}
                </Badge>
                {processId !== null && (
                  <Button size="xs" variant="default" disabled={own || busyId !== null} onClick={() => confirmRecordPaper(r, processId)}>
                    Record paper signature
                  </Button>
                )}
              </Group>
            }
          >
            <Text size="sm" c="dimmed">
              {r.kind === "HOUSEHOLD" ? "A lead signs for the household" : `Own agreement · ${r.householdName ?? `Household #${r.householdId}`}`}
              {" · "}
              {r.signedVersion === null ? "No recorded version" : `Signed version ${r.signedVersion}`} · Needs version {r.minimumVersion} or later
            </Text>
            {own && processId !== null && (
              <Text size="xs" c="dimmed">You can&apos;t record your own household&apos;s signature — someone outside your household must.</Text>
            )}
          </ComplianceCard>
        );
      })}
    </Stack>
  );
}
