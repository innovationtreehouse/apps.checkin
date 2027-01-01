"use client";

import type { Dispatch, SetStateAction } from "react";
import { Button, Group, Radio, Stack, Textarea, Tooltip } from "@mantine/core";
import { ConfirmButton } from "@checkin/component-ui";
import type { NotePrompt, Review } from "./trustedAdults";

export function ReviewDecisionControls({
    adultName, latest, priorNote, choice, needsChoice, sharedVal, isSelf, unchecked, hasLivePriorApproval, busyId,
    setShared, setNoteChoice, decide, openPrompt,
}: {
    adultName: string;
    latest: Review;
    priorNote: string | null;
    choice: "reuse" | "new" | undefined;
    needsChoice: boolean;
    sharedVal: string;
    isSelf: boolean;
    unchecked: boolean;
    hasLivePriorApproval: boolean;
    busyId: number | null;
    setShared: Dispatch<SetStateAction<Record<number, string>>>;
    setNoteChoice: Dispatch<SetStateAction<Record<number, "reuse" | "new">>>;
    decide: (reviewId: number, decision: string, extra?: Record<string, unknown>) => Promise<boolean>;
    openPrompt: (cfg: NotePrompt) => void;
}) {
    return (
        <Stack mt="md" gap="xs">
            {priorNote && (
                <Radio.Group
                    label="This trusted adult was previously dispositioned. Re-use the prior shared note, or write a new one?"
                    withAsterisk
                    value={choice ?? null}
                    onChange={(v) => {
                        const c = v as "reuse" | "new";
                        setNoteChoice((m) => ({ ...m, [latest.id]: c }));
                        // reuse -> load the prior note; new -> clear for fresh entry.
                        setShared((s) => ({ ...s, [latest.id]: c === "reuse" ? priorNote : "" }));
                    }}
                >
                    <Stack gap={4} mt={4}>
                        <Radio value="reuse" label={`Re-use existing message: “${priorNote}”`} />
                        <Radio value="new" label="Write a new message" />
                    </Stack>
                </Radio.Group>
            )}
            <Textarea
                withAsterisk
                label="Shared note — what keyholders & program leads should know (required to approve)"
                placeholder="e.g. Grandma (Jane Doe) may pick up Bobby and Sue."
                autosize
                minRows={2}
                // Until a choice is made on a previously-dispositioned item, keep the box locked
                // so the board can't sidestep the reuse/new decision.
                disabled={needsChoice && !choice}
                value={sharedVal}
                onChange={(e) => { const value = e.currentTarget.value; setShared((s) => ({ ...s, [latest.id]: value })); }}
            />
            <Tooltip
                label="You can't review a trusted adult tied to your own household — another board member must decide."
                multiline w={260}
                disabled={!isSelf}
            >
                <Group gap="xs">
                    <Tooltip
                        label={needsChoice && !choice ? "Choose re-use or write a new message first" : "Needs Shared Note to Approve"}
                        disabled={isSelf || unchecked || (!!sharedVal.trim() && !(needsChoice && !choice))}
                    >
                        <span>
                            <Button
                                size="xs" fz={15}
                                loading={busyId === latest.id}
                                disabled={isSelf || unchecked || !sharedVal.trim() || (needsChoice && !choice)}
                                onClick={() => decide(latest.id, "APPROVE", { sharedNote: sharedVal })}
                            >
                                Approve
                            </Button>
                        </span>
                    </Tooltip>
                    <Tooltip label="Reject this submission; the existing approval stays in effect." disabled={isSelf || unchecked || !hasLivePriorApproval} multiline w={260}>
                        <Button size="xs" fz={15} color="red" loading={busyId === latest.id} disabled={isSelf || unchecked} onClick={() => decide(latest.id, "DENY")}>
                            Deny
                        </Button>
                    </Tooltip>
                    {hasLivePriorApproval && (
                        <Tooltip label="Reject the changes AND revoke the existing approval — the adult is no longer authorized." multiline w={260} disabled={isSelf || unchecked}>
                            <ConfirmButton
                                size="xs" fz={15} variant="filled"
                                loading={busyId === latest.id}
                                disabled={isSelf || unchecked}
                                label="Deny & Revoke"
                                title="Deny and revoke this trusted adult?"
                                loss={
                                    <>
                                        This denies the submission and ends <strong>{adultName}</strong>&apos;s existing approval as a
                                        trusted adult. The family is told by email. The ended approval can&apos;t be restored: the
                                        Board would have to approve them again.
                                    </>
                                }
                                onConfirm={() => decide(latest.id, "DENY", { revokePriorApprovals: true })}
                            />
                        </Tooltip>
                    )}
                    <Button
                        size="xs" fz={15}
                        variant="light"
                        loading={busyId === latest.id}
                        disabled={isSelf || unchecked}
                        onClick={() => openPrompt({
                            title: "What information do you need from the family?",
                            reviewId: latest.id,
                            onSubmit: (note) => decide(latest.id, "REQUEST_INFO", { note }),
                        })}
                    >
                        Request info
                    </Button>
                </Group>
            </Tooltip>
        </Stack>
    );
}
