"use client";
import { useState } from "react";
import { Badge, Button, Group, Stack, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { noteText, type NoteDetails, type NoteLine } from "../lib/note";
import { send, useLoad } from "./api";

type ShownNote = Omit<NoteDetails, "currency"> & { currency?: string };

const textOf = (note: ShownNote, lines: NoteLine[], purchaser: string | null) =>
  noteText({ ...note, currency: note.currency ?? DEFAULT_CURRENCY }, lines, purchaser);

export function NoteBadge() {
  return <Badge color="orange">No receipt: signed note</Badge>;
}

/** A signed note, shown where a receipt shows its file. `purchaser` is null when the viewer isn't told who it is. */
export default function Note({ note, lines, purchaser, signed }: { note: ShownNote; lines: NoteLine[]; purchaser: string | null; signed: boolean }) {
  return (
    <Stack gap="xs">
      <Group gap="xs">
        <NoteBadge />
        <Badge variant="light" color={signed ? "green" : "gray"}>{signed ? "Signed" : "Not signed yet"}</Badge>
      </Group>
      <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>{textOf(note, lines, purchaser)}</Text>
    </Stack>
  );
}

/**
 * The note as its purchaser, the viewer, signs it: the text on screen is the text sent, and the
 * server refuses it once the note or their name has changed. `onSent` runs after each attempt, so
 * a refused note is read again. `blocked` says why it can't be signed yet.
 */
export function NoteToSign({ path, note, lines, blocked, onSent }: { path: string; note: ShownNote; lines: NoteLine[]; blocked?: string; onSent: () => void }) {
  const me = useLoad<{ profile: { name: string } }>("/api/profile");
  const [busy, setBusy] = useState(false);
  if (me.error) return <LoadError what="your name" message={me.error} onRetry={me.reload} />;
  if (!me.data) return <Text c="dimmed">Loading…</Text>;
  const text = textOf(note, lines, me.data.profile.name);
  const sign = async () => {
    setBusy(true);
    const signed = await send(path, "POST", { signedText: text }, "Note signed", "Couldn't sign this note", { runsFlow: true });
    setBusy(false);
    if (!signed) me.reload();
    onSent();
  };
  return (
    <Stack gap="xs">
      <NoteBadge />
      <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>{text}</Text>
      {blocked && <Text size="sm" c="dimmed">{blocked}</Text>}
      <Button w="fit-content" loading={busy} disabled={blocked !== undefined} onClick={() => void sign()}>Sign this note</Button>
    </Stack>
  );
}
