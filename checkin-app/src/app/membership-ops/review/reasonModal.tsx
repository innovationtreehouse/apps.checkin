"use client";

import type { ReactNode } from "react";
import { Stack, Text, Textarea } from "@mantine/core";
import { showError } from "@checkin/component-ui";
import { modals } from "@mantine/modals";

/** A confirm modal that needs a written reason: an empty reason shows `missingReason` and keeps it open. */
export function openReasonModal({ title, body, extra, confirmLabel, color, missingReason, onReason }: {
  title: string;
  body: ReactNode;
  extra?: ReactNode;
  confirmLabel: string;
  color?: string;
  missingReason: string;
  onReason: (reason: string) => void;
}) {
  let reason = "";
  const modalId = modals.openConfirmModal({
    title,
    children: (
      <Stack gap="xs">
        <Text size="sm">{body}</Text>
        <Textarea label="Reason" required autosize minRows={2} onChange={(e) => { reason = e.currentTarget.value; }} />
        {extra}
      </Stack>
    ),
    labels: { confirm: confirmLabel, cancel: "Cancel" },
    ...(color && { confirmProps: { color } }),
    closeOnConfirm: false,
    onConfirm: () => {
      if (!reason.trim()) {
        showError(missingReason);
        return;
      }
      modals.close(modalId);
      onReason(reason.trim());
    },
  });
}
