"use client";

import { useState, useCallback } from "react";
import {
    Badge,
    Button,
    Card,
    Group,
    Modal,
    Stack,
    Text,
    Textarea,
    TextInput,
} from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { modals } from "@mantine/modals";
import { IconPlus } from "@tabler/icons-react";
import { ConfirmButton, errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { isValidPhone } from "@/lib/phone";
import { useDisplayTimezone } from "@/components/TimezoneProvider";
import { TrustedAdultContact } from "@/components/TrustedAdultContact";
import { isAuthorizedApproval, renewalOpenBefore, reviewDay } from "@/lib/trusted-adult/filters";

const STATUS_META: Record<string, { label: string; color: string }> = {
    PENDING_BOARD_REVIEW: { label: "Awaiting board review", color: "yellow" },
    PENDING_SUBJECT_ACTION: { label: "Board needs more info — see email", color: "orange" },
    APPROVED: { label: "Approved", color: "treehouseGreen" },
    DENIED: { label: "Denied", color: "red" },
    EXPIRED: { label: "Expired", color: "gray" },
    REVOKED: { label: "Withdrawn", color: "gray" },
};

interface Review {
    id: number;
    kind: string;
    status: string;
    sharedNote: string | null;
    effectiveFrom: string | null;
    reviewBy: string | null;
    proposedName: string | null;
    proposedPhone: string | null;
    proposedEmail: string | null;
    proposedContext: string | null;
    createdAt: string;
}
interface TrustedAdult {
    id: number;
    trustedAdultName: string | null;
    trustedAdultPhone: string | null;
    trustedAdultEmail: string | null;
    familyContext: string;
    createdAt: string;
    reviews: Review[];
}

export default function TrustedAdultPanel() {
    const { data, error, reload } = useLoad<{ trustedAdults: TrustedAdult[] }>("/api/trusted-adults/mine");
    const items = (!error && data?.trustedAdults) || [];
    const [now] = useState(() => Date.now());
    const timeZone = useDisplayTimezone();
    const [opened, { open, close }] = useDisclosure(false);
    const [submitting, setSubmitting] = useState(false);
    const [attempted, setAttempted] = useState(false);

    const [trustedAdultName, setTrustedAdultName] = useState("");
    const [trustedAdultPhone, setTrustedAdultPhone] = useState("");
    const [trustedAdultEmail, setTrustedAdultEmail] = useState("");
    const [familyContext, setFamilyContext] = useState("");
    // Set while resubmitting an EXISTING trusted adult with edited info; null for a
    // fresh add. Drives the endpoint and the modal's copy.
    const [resubmitId, setResubmitId] = useState<number | null>(null);
    // Set with resubmitId while answering the board's request for more information.
    const [answering, setAnswering] = useState(false);
    const [reply, setReply] = useState("");

    const closeModal = useCallback(() => {
        setAttempted(false);
        setResubmitId(null);
        setAnswering(false);
        close();
    }, [close]);

    // Open the modal blank for a new disclosure.
    const startAdd = useCallback(() => {
        setResubmitId(null);
        setAnswering(false);
        setTrustedAdultName("");
        setTrustedAdultPhone("");
        setTrustedAdultEmail("");
        setFamilyContext("");
        setAttempted(false);
        open();
    }, [open]);

    // Open the modal pre-filled with the trusted adult's current facts, to resubmit
    // with changes. The prior approval (if any) stays live until the board approves.
    const startResubmit = useCallback((ta: TrustedAdult) => {
        setResubmitId(ta.id);
        setAnswering(false);
        setTrustedAdultName(ta.trustedAdultName ?? "");
        setTrustedAdultPhone(ta.trustedAdultPhone ?? "");
        setTrustedAdultEmail(ta.trustedAdultEmail ?? "");
        setFamilyContext(ta.familyContext ?? "");
        setAttempted(false);
        open();
    }, [open]);

    // Open the modal to answer the board's question, pre-filled with the facts the review
    // carries (its proposed edits if any, else the adult's record).
    const startAnswer = useCallback((ta: TrustedAdult, review: Review) => {
        const edited = review.proposedName != null;
        setResubmitId(ta.id);
        setAnswering(true);
        setReply("");
        setTrustedAdultName((edited ? review.proposedName : ta.trustedAdultName) ?? "");
        setTrustedAdultPhone((edited ? review.proposedPhone : ta.trustedAdultPhone) ?? "");
        setTrustedAdultEmail((edited ? review.proposedEmail : ta.trustedAdultEmail) ?? "");
        setFamilyContext((edited ? review.proposedContext : ta.familyContext) ?? "");
        setAttempted(false);
        open();
    }, [open]);

    async function submit() {
        setSubmitting(true);
        try {
            const url = resubmitId ? `/api/trusted-adults/${resubmitId}/resubmit` : "/api/trusted-adults";
            await api(url, {
                method: "POST",
                body: JSON.stringify({
                    trustedAdultName, trustedAdultPhone, trustedAdultEmail, familyContext,
                    ...(answering ? { answer: true, reply } : {}),
                }),
            });
            showSuccess("Sent to the board for review.");
            close();
            setResubmitId(null);
            setAnswering(false);
            setReply("");
            setTrustedAdultName("");
            setTrustedAdultPhone("");
            setTrustedAdultEmail("");
            setFamilyContext("");
            setAttempted(false);
            reload();
        } catch (e) {
            showError(errorMessage(e));
        } finally {
            setSubmitting(false);
        }
    }

    async function act(id: number, action: "renew" | "withdraw" | "hide", done: string, payload?: Record<string, unknown>): Promise<boolean> {
        try {
            await api(`/api/trusted-adults/${id}/${action}`, {
                method: "POST",
                ...(payload ? { body: JSON.stringify(payload) } : {}),
            });
            showSuccess(done);
            reload();
            return true;
        } catch (e) {
            showError(errorMessage(e));
            return false;
        }
    }

    // Permanently hides a withdrawn trusted adult from the household's view. The
    // record is kept for the board/audit — confirm because it can't be undone here.
    function confirmDelete(ta: TrustedAdult) {
        modals.openConfirmModal({
            title: "Delete this trusted adult?",
            children: (
                <Text size="sm">
                    This permanently removes <strong>{ta.trustedAdultName || "this trusted adult"}</strong> from your
                    list. You won&apos;t see it again. The board keeps a record for its files.
                </Text>
            ),
            labels: { confirm: "Delete", cancel: "Cancel" },
            confirmProps: { color: "red" },
            onConfirm: () => act(ta.id, "hide", "Trusted adult deleted."),
        });
    }

    // Validate phone and email independently so both light up at once when both
    // are wrong. At least one contact method is required. Errors surface only
    // after a submit attempt — never while typing.
    const phoneTrim = trustedAdultPhone.trim();
    const emailTrim = trustedAdultEmail.trim();
    const missingContact = !phoneTrim && !emailTrim;
    const phoneBad = !!phoneTrim && !isValidPhone(phoneTrim);
    const emailBad = !!emailTrim && !isValidEmail(emailTrim);
    const contactInvalid = missingContact || phoneBad || emailBad;

    const nameError = attempted && !trustedAdultName.trim() ? "Enter the trusted adult's name." : undefined;
    const phoneError = attempted && phoneBad ? "That phone number doesn't look right."
        : attempted && missingContact ? "Enter a phone number or an email — at least one."
            : undefined;
    const emailError = attempted && emailBad ? "That email address doesn't look right." : undefined;
    const contextError = attempted && !familyContext.trim() ? "Add the board context." : undefined;

    return (
        <Stack gap="sm">
            <Group justify="space-between" align="flex-start">
                <Text size="sm" c="dimmed" style={{ maxWidth: 520 }}>
                    Name an adult outside your household who the board should know about (e.g. who may pick up your
                    kids). The board reviews each one; an approval is valid for one year.
                </Text>
                <Button size="xs" fz={15} leftSection={<IconPlus size={14} />} onClick={startAdd} style={{ flexShrink: 0 }}>
                    Add a trusted adult
                </Button>
            </Group>

            {error && <LoadError what="your trusted adults" message={error} onRetry={reload} />}
            {!data && !error && <Text c="dimmed" size="sm">Loading…</Text>}
            {data && !error && items.length === 0 && (
                <Text c="dimmed" size="sm">No trusted adults added yet.</Text>
            )}

            {items.map((ta) => {
                const latest = ta.reviews[0];
                // Live approval wins: mirror /operational — while an unexpired approval stands
                // the adult is still authorized, even if a newer change is pending or was denied.
                // That newer review is a footnote, not the headline.
                const liveApproval = ta.reviews.find((r) => isAuthorizedApproval(r, new Date(), timeZone)) ?? null;
                const latestPending = !!latest && (latest.status === "PENDING_BOARD_REVIEW" || latest.status === "PENDING_SUBJECT_ACTION");
                const changePending = !!liveApproval && latestPending;
                const needsAnswer = latest?.status === "PENDING_SUBJECT_ACTION";
                const changeDeclined = !!liveApproval && latest?.status === "DENIED";
                // An approval past its date reads as expired before the nightly sweep flips it.
                const effectiveStatus = liveApproval ? "APPROVED" : latest?.status === "APPROVED" ? "EXPIRED" : (latest?.status ?? "PENDING_BOARD_REVIEW");
                const meta = STATUS_META[effectiveStatus] ?? { label: effectiveStatus, color: "gray" };
                // Dates + shared note come from the operative review: the live approval when
                // there is one, otherwise the latest.
                const source = liveApproval ?? latest;
                const reviewBy = source?.reviewBy ? new Date(source.reviewBy) : null;
                const expiringSoon =
                    reviewBy && effectiveStatus === "APPROVED" && reviewBy < renewalOpenBefore(new Date(now), timeZone);
                const canResubmit = !changePending && (!!liveApproval || ["EXPIRED", "DENIED", "REVOKED"].includes(effectiveStatus));
                // Mirrors renewTrustedAdult: a live approval renews only inside the expiry warning window.
                const canRenew = canResubmit && (!liveApproval || !!expiringSoon);

                return (
                    <Card key={ta.id} withBorder radius="md" padding="sm">
                        <Group justify="space-between" align="flex-start" wrap="nowrap">
                            <div>
                                <Group gap="xs">
                                    <Text fw={600} size="sm">{ta.trustedAdultName || "Trusted adult"}</Text>
                                    <Badge color={meta.color} size="sm">{meta.label}</Badge>
                                </Group>
                                <TrustedAdultContact phone={ta.trustedAdultPhone} email={ta.trustedAdultEmail} />
                                <Text size="sm" mt={4}>{ta.familyContext}</Text>
                                {latestPending && latest?.proposedName != null && (
                                    <Card withBorder radius="sm" padding="xs" mt={6} bg="var(--mantine-color-blue-light)">
                                        <Text size="xs" fw={600} c="blue">
                                            {needsAnswer ? "Pending update — the board needs more information" : "Pending update — awaiting the board"}
                                        </Text>
                                        <Text size="sm">{latest.proposedName}</Text>
                                        <TrustedAdultContact phone={latest.proposedPhone} email={latest.proposedEmail} />
                                        <Text size="sm">{latest.proposedContext}</Text>
                                        {liveApproval && <Text size="xs" c="dimmed" mt={2}>Your existing approval stays in effect until the board reviews this.</Text>}
                                    </Card>
                                )}
                                {needsAnswer && liveApproval && (
                                    <Text size="xs" c="orange" mt={4}>The board needs more information about your recent request — see email. Your approval stays in effect meanwhile.</Text>
                                )}
                                {changePending && !needsAnswer && latest?.proposedName == null && (
                                    <Text size="xs" c="blue" mt={4}>Resubmission awaiting board review — your approval stays in effect meanwhile.</Text>
                                )}
                                {changeDeclined && (
                                    <Text size="xs" c="orange" mt={4}>The board declined your recent change. Your prior approval below stays in effect.</Text>
                                )}
                                {source?.sharedNote && (
                                    <Text size="sm" mt={4} c="teal">
                                        Board note (seen by front desk & program leads): {source.sharedNote}
                                    </Text>
                                )}
                                {reviewBy && effectiveStatus === "APPROVED" && (
                                    <Text size="xs" c={expiringSoon ? "orange" : "dimmed"} mt={4}>
                                        Valid until {reviewDay(reviewBy, timeZone)}
                                        {expiringSoon ? " — expiring soon" : ""}
                                    </Text>
                                )}
                            </div>
                            <Group gap="xs" style={{ flexShrink: 0 }}>
                                {latest?.status === "PENDING_SUBJECT_ACTION" && (
                                    <Button size="xs" fz={15} variant="light" color="orange" onClick={() => startAnswer(ta, latest)}>
                                        Answer the board
                                    </Button>
                                )}
                                {canResubmit && (
                                    <>
                                        {canRenew && (
                                            <Button size="xs" fz={15} variant="light" onClick={() => act(ta.id, "renew", "Sent to the board for review.")}>
                                                Resubmit (same info)
                                            </Button>
                                        )}
                                        <Button size="xs" fz={15} variant="light" color="blue" onClick={() => startResubmit(ta)}>
                                            Submit with new info
                                        </Button>
                                    </>
                                )}
                                {changePending ? (
                                    <ConfirmButton
                                        size="xs" fz={15} variant="subtle"
                                        label="Cancel change request"
                                        title="Cancel this change request?"
                                        loss={
                                            <>
                                                This withdraws your pending request about <strong>{ta.trustedAdultName || "this trusted adult"}</strong> before
                                                the Board decides. Their current approval stays as it is. To make the change later, you&apos;d
                                                have to send it to the Board again.
                                            </>
                                        }
                                        onConfirm={() => act(ta.id, "withdraw", "Change request cancelled.", { scope: "change" })}
                                    />
                                ) : (liveApproval || latestPending) ? (
                                    <ConfirmButton
                                        size="xs" fz={15} variant="subtle"
                                        label="Withdraw"
                                        title="Withdraw this trusted adult?"
                                        loss={
                                            <>
                                                {liveApproval
                                                    ? <>This ends <strong>{ta.trustedAdultName || "this trusted adult"}</strong>&apos;s approval at once.</>
                                                    : <>This withdraws your request for <strong>{ta.trustedAdultName || "this trusted adult"}</strong> before the Board decides.</>}
                                                {" "}It can&apos;t be undone: your family would have to go back to the Board to have them approved.
                                            </>
                                        }
                                        onConfirm={() => act(ta.id, "withdraw", "Trusted adult withdrawn.")}
                                    />
                                ) : null}
                                {!liveApproval && latest?.status === "REVOKED" && (
                                    <Button size="xs" fz={15} variant="subtle" color="red" onClick={() => confirmDelete(ta)}>
                                        Delete
                                    </Button>
                                )}
                            </Group>
                        </Group>
                    </Card>
                );
            })}

            <Modal opened={opened} onClose={closeModal} title={answering ? "Answer the board" : resubmitId ? "Resubmit with updated info" : "Add a trusted adult"} size="lg">
                <Stack>
                    {answering && (
                        <>
                            <Text size="sm" c="dimmed">
                                The board asked for more information (see their email). Reply below and change any
                                details they asked about; this goes back to the board. Any current approval stays in
                                effect until the board decides.
                            </Text>
                            <Textarea
                                label="Your reply to the board"
                                minRows={3}
                                autosize
                                value={reply}
                                onChange={(e) => setReply(e.currentTarget.value)}
                            />
                        </>
                    )}
                    {resubmitId && !answering && (
                        <Text size="sm" c="dimmed">
                            This goes to the board as a changed record. Any current approval stays in
                            effect for the front desk until the board reviews these changes.
                        </Text>
                    )}
                    <TextInput
                        label="Trusted adult's name"
                        value={trustedAdultName}
                        onChange={(e) => setTrustedAdultName(e.currentTarget.value)}
                        error={nameError}
                        required
                    />
                    <Text c="blue" fw={600} size="sm">
                        Phone or email is required — at least one.
                    </Text>
                    <TextInput
                        label="Their phone"
                        type="tel"
                        value={trustedAdultPhone}
                        onChange={(e) => setTrustedAdultPhone(e.currentTarget.value)}
                        error={phoneError}
                    />
                    <TextInput
                        label="Their email"
                        type="email"
                        value={trustedAdultEmail}
                        onChange={(e) => setTrustedAdultEmail(e.currentTarget.value)}
                        error={emailError}
                    />
                    <Textarea
                        label="For the board: your relationship to this adult, and any limits on it"
                        description="Seen only by the board and your household. Naming a trusted adult creates a Dual Relationship — it lets them have one-on-one contact with your Youth, message them privately, and transport them, without the usual Observable-and-Interruptible, open-communication, and travel rules defined in Treehouse policy. Tell us your relationship to them. If you want to narrow that scope — e.g. no transport, no private messaging, supervised only, or custody/contact restrictions — state it here."
                        minRows={4}
                        autosize
                        value={familyContext}
                        onChange={(e) => setFamilyContext(e.currentTarget.value)}
                        error={contextError}
                        required
                    />
                    <Group justify="flex-end">
                        <Button variant="default" onClick={closeModal}>Cancel</Button>
                        <Button
                            onClick={() => {
                                setAttempted(true);
                                if (!trustedAdultName.trim() || contactInvalid || !familyContext.trim()) return;
                                submit();
                            }}
                            loading={submitting}
                        >
                            {answering ? "Send back to the Board" : resubmitId ? "Resubmit for board review" : "Submit for board review"}
                        </Button>
                    </Group>
                </Stack>
            </Modal>
        </Stack>
    );
}
