"use client";

import { Button, Group, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import type { NotePrompt, Review } from "./trustedAdults";

export function OverrideControls({ adultName, latest, status, resettable, isSelf, unchecked, hasLivePriorApproval, busyId, override, openPrompt }: {
    adultName: string;
    latest: Review;
    status: string;
    resettable: boolean;
    isSelf: boolean;
    unchecked: boolean;
    hasLivePriorApproval: boolean;
    busyId: number | null;
    override: (reviewId: number, action: string, extra?: Record<string, unknown>) => Promise<boolean>;
    openPrompt: (cfg: NotePrompt) => void;
}) {
    const revokeLabel = (status === "DENIED" || status === "REVOKED") && hasLivePriorApproval ? "Revoke approval" : "Revoke";
    const confirmRevoke = () => modals.openConfirmModal({
        title: "Revoke this trusted adult?",
        children: (
            <Text size="sm">
                {hasLivePriorApproval
                    ? <>This ends <strong>{adultName}</strong>&apos;s approval as a trusted adult.</>
                    : <><strong>{adultName}</strong> has no approval in force. This marks them revoked.</>}
                {" "}The family is told by email. A revoke can&apos;t be undone: the family would have to resubmit them.
            </Text>
        ),
        labels: { confirm: revokeLabel, cancel: "Cancel" },
        confirmProps: { color: "red" },
        onConfirm: () => void override(latest.id, "revoke"),
    });
    return (
        <Group gap="xs" mt="md">
            <Text size="xs" c="dimmed">Override:</Text>
            {resettable && (
            <Button
                size="xs" fz={15}
                variant="subtle"
                disabled={isSelf || unchecked}
                loading={busyId === latest.id}
                onClick={() => openPrompt({
                    title: "Reason for the reset (the review goes back to the board)",
                    reviewId: latest.id,
                    onSubmit: (reason) => override(latest.id, "reset", { reason }),
                })}
            >
                Reset
            </Button>
            )}
            <Button size="xs" fz={15} variant="subtle" color="gray" disabled={isSelf || unchecked} loading={busyId === latest.id} onClick={confirmRevoke}>
                {revokeLabel}
            </Button>
        </Group>
    );
}
