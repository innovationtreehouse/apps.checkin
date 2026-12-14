"use client";

import { Button, Group, Text } from "@mantine/core";
import type { NotePrompt, Review } from "./trustedAdults";

export function OverrideControls({ latest, status, resettable, isSelf, unchecked, hasLivePriorApproval, busyId, override, openPrompt }: {
    latest: Review;
    status: string;
    resettable: boolean;
    isSelf: boolean;
    unchecked: boolean;
    hasLivePriorApproval: boolean;
    busyId: number | null;
    override: (reviewId: number, action: string, extra?: Record<string, unknown>) => Promise<void>;
    openPrompt: (cfg: NotePrompt) => void;
}) {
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
                    onSubmit: (reason) => override(latest.id, "reset", { reason }),
                })}
            >
                Reset
            </Button>
            )}
            <Button size="xs" fz={15} variant="subtle" color="gray" disabled={isSelf || unchecked} loading={busyId === latest.id} onClick={() => override(latest.id, "revoke")}>
                {status === "DENIED" && hasLivePriorApproval ? "Revoke approval" : "Revoke"}
            </Button>
        </Group>
    );
}
