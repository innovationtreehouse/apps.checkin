"use client";
import { useEffect, useState } from "react";
import { Alert } from "@mantine/core";

export const READING_STATES: ReadonlySet<string> = new Set(["ocr_queued", "auto_upload", "uploaded"]);
const READING_POLL_EVERY_MS = 3_000;
const READING_POLL_FOR_MS = 3 * 60_000;

// At `uploaded` the checks are running, or a mailed body waits for its message's other files; the text holds for both.
const NOW: Record<string, string> = {
  ocr_queued: "Saved. Waiting to be read.",
  auto_upload: "Saved. Reading it now.",
  uploaded: "Saved. The automatic checks haven't finished.",
};

/** Shown while the receipt waits to be read, is being read or awaits its checks: reloads it every 3 seconds for 3 minutes. */
export default function ReadingNotice({ state, reload }: { state: string; reload: () => unknown }) {
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started < READING_POLL_FOR_MS) return void reload();
      clearInterval(timer);
      setStopped(true);
    }, READING_POLL_EVERY_MS);
    return () => clearInterval(timer);
  }, [reload]);
  const still = state === "uploaded" ? "The automatic checks still haven't finished." : "Still reading.";
  return <Alert color="blue">{stopped ? `${still} This page updates when you reload it.` : NOW[state]}</Alert>;
}
