"use client";
import { useState, type ReactNode } from "react";
import { ActionIcon, Button, Group, Modal, Text, type ButtonProps } from "@mantine/core";

/**
 * The button for an action that can't be undone: it always asks first, and `loss` says what will
 * be lost. `onConfirm` announces its own outcome and resolves to whether it worked; the dialog
 * stays open until it does. With `icon` the button shows only the icon and `label` names it.
 */
export function ConfirmButton({ label, icon, title, loss, onConfirm, ...trigger }: {
  label: string;
  icon?: ReactNode;
  title: string;
  loss: ReactNode;
  onConfirm: () => Promise<boolean>;
} & Pick<ButtonProps, "size" | "fz" | "variant" | "loading" | "disabled">) {
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);

  async function confirm() {
    setBusy(true);
    try {
      if (await onConfirm()) setOpened(false);
    } finally {
      setBusy(false);
    }
  }

  // `trigger` also carries the ref and handlers a wrapping Tooltip adds, so it goes on the button itself.
  return (
    <>
      {icon
        ? <ActionIcon color="red" aria-label={label} {...trigger} onClick={() => setOpened(true)}>{icon}</ActionIcon>
        : <Button color="red" {...trigger} onClick={() => setOpened(true)}>{label}</Button>}
      <Modal opened={opened} onClose={() => { if (!busy) setOpened(false); }} title={title}>
        <Text size="sm" mb="md">{loss}</Text>
        <Group justify="flex-end">
          <Button variant="default" disabled={busy} onClick={() => setOpened(false)}>Cancel</Button>
          <Button color="red" loading={busy} onClick={() => void confirm()}>{label}</Button>
        </Group>
      </Modal>
    </>
  );
}
