"use client";

import { useId, useState } from "react";
import { useSession } from "next-auth/react";
import { Button, Card, Group, Stack, Text, Textarea, Title } from "@mantine/core";
import { errorMessage, showError, showSuccess } from "@checkin/component-ui";
import { api } from "@/lib/api";
import { sharesHousehold } from "@/lib/conflictOfInterest";
import { useOrgTime } from "@/components/TimezoneProvider";

export type Signing = {
  processId: number;
  contractStarted: boolean;
  signerName: string | null;
  contractSignedAt: string | null;
};

// Board view of a household's agreement signing: who signed, or whose request is
// open, with "Reset signing" to recall a stuck request so another lead can sign.
// It is off for the viewer's own household, which the server refuses.
export function SigningStatusCard({ householdId, signing, onChange }: { householdId: number; signing: Signing | null; onChange: () => void }) {
  const [resetting, setResetting] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const { formatDate } = useOrgTime();
  const ownHousehold = sharesHousehold(useSession().data?.user?.householdId, householdId);
  const refusalId = useId();

  if (!signing || (!signing.contractSignedAt && !signing.contractStarted && !signing.signerName)) return null;

  const reset = async () => {
    setSaving(true);
    try {
      await api("/api/membership-ops/applications/external", {
        method: "POST",
        body: JSON.stringify({ processId: signing.processId, action: "reset-signing", reason }),
      });
      showSuccess("Signing reset. The next lead to click sign gets a new request.");
      setResetting(false);
      setReason("");
      onChange();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  const who = signing.signerName ?? "A household lead";
  return (
    <Card withBorder padding="md">
      <Stack gap="xs">
        <Title order={5}>Membership agreement</Title>
        {signing.contractSignedAt ? (
          <Text size="sm">
            {signing.signerName ? `Signed by ${signing.signerName}` : "Signed"}, {formatDate(signing.contractSignedAt, { year: "numeric", month: "short", day: "numeric" })}
          </Text>
        ) : (
          <>
            <Text size="sm">{who} started signing and hasn&apos;t finished.</Text>
            {ownHousehold ? (
              <>
                <Button variant="light" size="xs" w="fit-content" disabled aria-describedby={refusalId}>Reset signing…</Button>
                <Text id={refusalId} size="sm" c="dimmed">You can&apos;t reset signing for your own household — someone outside your household must.</Text>
              </>
            ) : resetting ? (
              <Stack gap="xs">
                <Text size="sm" c="dimmed">
                  Resetting recalls this request. The next lead to click sign gets a new one, which Zoho charges for.
                </Text>
                <Textarea label="Reason" value={reason} onChange={(e) => setReason(e.currentTarget.value)} autosize minRows={2} />
                <Group gap="xs">
                  <Button color="red" size="xs" loading={saving} disabled={!reason.trim()} onClick={reset}>Reset signing</Button>
                  <Button variant="subtle" size="xs" disabled={saving} onClick={() => setResetting(false)}>Cancel</Button>
                </Group>
              </Stack>
            ) : (
              <Button variant="light" size="xs" w="fit-content" onClick={() => setResetting(true)}>Reset signing…</Button>
            )}
          </>
        )}
      </Stack>
    </Card>
  );
}
