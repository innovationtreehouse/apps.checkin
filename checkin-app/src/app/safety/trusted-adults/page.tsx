"use client";

import { useState } from "react";
import { Center, Loader, SegmentedControl, Stack, Text, Title } from "@mantine/core";
import { errorMessage, HttpError, LoadError, showError, showSuccess, useUrlChoice } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { useCloseIfGone } from "@/hooks/useCloseIfGone";
import { useRequireRole } from "@/hooks/useRequireRole";
import { TRUSTED_ADULTS_ROLES } from "@/lib/nav/sections/safety";
import { NotePromptModal } from "./NotePromptModal";
import { TrustedAdultCard } from "./TrustedAdultCard";
import { label, type NotePrompt, type TrustedAdult } from "./trustedAdults";

const LISTS = ["queue", "decided"] as const;

export default function AdminTrustedAdultsPage() {
    const { ready, loading: authLoading, user } = useRequireRole(TRUSTED_ADULTS_ROLES);
    const [list, setList] = useUrlChoice("list", LISTS, "queue");
    const showsDecided = list === "decided";
    const query = showsDecided ? "?list=decided" : "";
    const { data, error, reload } = useLoad<{ trustedAdults: TrustedAdult[] }>(ready ? `/api/safety/trusted-adults${query}` : null);
    const items = (!error && data?.trustedAdults) || [];
    // The server's conflict check against the viewer's own household, per link.
    const checked = useLoad<{ conflicts: { trustedAdultId: number; conflict: boolean }[] }>(ready ? `/api/safety/trusted-adults/conflicts${query}` : null);
    const conflictById = new Map((checked.data?.conflicts ?? []).map((c) => [c.trustedAdultId, c.conflict]));
    const conflictCheckFailed = checked.error != null;
    // A link that joined the list since the last check needs a fresh one, so both reload together.
    const reloadList = async () => { await Promise.all([reload(), checked.reload()]); };
    const [busyId, setBusyId] = useState<number | null>(null);
    const [shared, setShared] = useState<Record<number, string>>({});
    // When a prior board note exists, force the board to pick "reuse" or "write new"
    // before approving — no default, so submitting is a deliberate choice, not a stale carry-over.
    const [noteChoice, setNoteChoice] = useState<Record<number, "reuse" | "new">>({});
    // Native in-app prompt (replaces window.prompt): cancel closes without acting,
    // so no decision fires unless the board submits a note.
    const [prompt, setPrompt] = useState<NotePrompt | null>(null);
    const [promptVal, setPromptVal] = useState("");
    // The status the prompt's review had when the prompt opened.
    const [promptStatus, setPromptStatus] = useState<string | undefined>();
    const statusOf = (reviewId: number) => data?.trustedAdults.find((t) => t.reviews[0]?.id === reviewId)?.reviews[0]?.status;
    const openPrompt = (cfg: NotePrompt) => {
        setPromptStatus(statusOf(cfg.reviewId));
        setPromptVal("");
        setPrompt(cfg);
    };
    // A review whose status changed counts as gone: its card may no longer offer the dialog's action.
    const closePromptIfGone = useCloseIfGone(
        (reviewId) => statusOf(reviewId) === promptStatus,
        (reviewId) => setPrompt((open) => (open?.reviewId === reviewId ? null : open)),
    );

    // A failure shows away from its card, so it is titled with the household it concerns.
    const failed = async (reviewId: number, e: unknown) => {
        const ta = items.find((t) => t.reviews[0]?.id === reviewId);
        showError(errorMessage(e), {
            key: `trusted-adult-review-${reviewId}`,
            title: ta?.household?.name || `Household ${ta?.household?.id ?? ""}`.trim(),
        });
        // A 409 means the review moved on under the board; re-read so the card shows where it is now.
        if (e instanceof HttpError && e.status === 409) {
            await reloadList();
            closePromptIfGone(reviewId);
        }
    };

    const decide = async (reviewId: number, decision: string, extra?: Record<string, unknown>): Promise<boolean> => {
        setBusyId(reviewId);
        try {
            const body = await api<{ status: string }>("/api/safety/trusted-adults/decision", {
                method: "POST",
                body: JSON.stringify({ reviewId, decision, ...extra }),
            });
            showSuccess(`Recorded: ${label(body.status)}.`);
            await reloadList();
            return true;
        } catch (e) {
            await failed(reviewId, e);
            return false;
        } finally {
            setBusyId(null);
        }
    };

    const override = async (reviewId: number, action: string, extra?: Record<string, unknown>): Promise<boolean> => {
        setBusyId(reviewId);
        try {
            await api("/api/safety/trusted-adults/override", {
                method: "POST",
                body: JSON.stringify({ reviewId, action, ...extra }),
            });
            await reloadList();
            // A queued card shows its new status after the re-read. A decided one leaves the list, so a message says where it went.
            if (showsDecided) showSuccess(action === "reset" ? "Reset. It is back in the queue." : "Revoked.");
            return true;
        } catch (e) {
            await failed(reviewId, e);
            return false;
        } finally {
            setBusyId(null);
        }
    };

    if (authLoading) {
        return (
            <Center h={200}>
                <Loader />
            </Center>
        );
    }

    if (!ready) return null;

    return (
        <Stack>
            <NotePromptModal prompt={prompt} value={promptVal} onChange={setPromptVal} onClose={() => setPrompt(null)} />
            <div>
                <Title order={2}>Trusted Adults — Board Review</Title>
                <Text c="dimmed" size="sm">
                    {showsDecided
                        ? "Trusted adults not in the queue whose latest review the Board approved or denied, or who have an approval in force."
                        : `Household-disclosed trusted adults (a.k.a. dual relationships) awaiting review, awaiting the family,
                    or expired with no approval in force. A single board member settles each. Approving requires a shared note that front-desk
                    keyholders and program leads will see.`}
                </Text>
            </div>
            <SegmentedControl
                aria-label="Trusted adults to show"
                value={list}
                onChange={setList}
                data={[{ label: "Queue", value: "queue" }, { label: "Decided", value: "decided" }]}
                style={{ alignSelf: "flex-start" }}
            />

            {!data && !error && <Center h={200}><Loader /></Center>}
            {error && <LoadError what={showsDecided ? "the decided trusted adults" : "the trusted-adult queue"} message={error} onRetry={reload} />}
            {data && !error && items.length === 0 && <Text c="dimmed">{showsDecided ? "Nothing decided." : "Nothing in the queue."}</Text>}

            {items.map((ta) => (
                <TrustedAdultCard
                    key={ta.id}
                    ta={ta}
                    user={user}
                    serverConflict={conflictById.get(ta.id)}
                    conflictCheckFailed={conflictCheckFailed}
                    busyId={busyId}
                    shared={shared}
                    setShared={setShared}
                    noteChoice={noteChoice}
                    setNoteChoice={setNoteChoice}
                    decide={decide}
                    override={override}
                    openPrompt={openPrompt}
                />
            ))}
        </Stack>
    );
}
