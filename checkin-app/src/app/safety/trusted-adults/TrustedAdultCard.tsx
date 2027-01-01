"use client";

import type { Dispatch, SetStateAction } from "react";
import { Badge, Card, Group, Text } from "@mantine/core";
import { useDisplayTimezone } from "@/components/TimezoneProvider";
import { TrustedAdultContact } from "@/components/TrustedAdultContact";
import type { RequireRoleResult } from "@/hooks/useRequireRole";
import { isAuthorizedApproval, reviewDay } from "@/lib/trusted-adult/filters";
import { cannotConfirmNoConflict, isTrustedAdultConflict, type TrustedAdultIdentity } from "@/lib/trusted-adult/conflict";
import { OverrideControls } from "./OverrideControls";
import { ReviewDecisionControls } from "./ReviewDecisionControls";
import {
    daysBetween,
    label,
    priorDecisionReview,
    PRIOR_DECISION_META,
    STATUS_COLORS,
    type NotePrompt,
    type TrustedAdult,
} from "./trustedAdults";

export function TrustedAdultCard({
    ta, user, serverConflict, conflictCheckFailed, busyId, shared, setShared, noteChoice, setNoteChoice,
    decide, override, openPrompt,
}: {
    ta: TrustedAdult;
    user: RequireRoleResult["user"];
    /** The server's conflict check for this link; undefined until it has one. */
    serverConflict: boolean | undefined;
    conflictCheckFailed: boolean;
    busyId: number | null;
    shared: Record<number, string>;
    setShared: Dispatch<SetStateAction<Record<number, string>>>;
    noteChoice: Record<number, "reuse" | "new">;
    setNoteChoice: Dispatch<SetStateAction<Record<number, "reuse" | "new">>>;
    decide: (reviewId: number, decision: string, extra?: Record<string, unknown>) => Promise<boolean>;
    override: (reviewId: number, action: string, extra?: Record<string, unknown>) => Promise<boolean>;
    openPrompt: (cfg: NotePrompt) => void;
}) {
    const now = new Date();
    const adultName = ta.trustedAdultPerson?.name || ta.trustedAdultName || "trusted adult";
    const timeZone = useDisplayTimezone();
    const latest = ta.reviews[0];
    const status = latest?.status ?? "PENDING_BOARD_REVIEW";
    const pending = status === "PENDING_BOARD_REVIEW";
    const denied = status === "DENIED";
    // Approval copies the proposed facts onto the adult, so they are a proposal only before it or after a denial.
    const showsProposal = latest?.proposedName != null && (pending || status === "PENDING_SUBJECT_ACTION" || denied);
    // Mirrors resetReview: a denial, or an approval in force that is not an approved change.
    const resettable = denied
        || (latest?.status === "APPROVED" && latest.proposedName == null && isAuthorizedApproval(latest, now, timeZone));
    const sharedVal = latest ? shared[latest.id] ?? "" : "";
    const prior = priorDecisionReview(ta.reviews);
    const priorMeta = prior?.decision ? PRIOR_DECISION_META[prior.decision] : null;
    // A MODIFIED resubmission carries CHANGED facts (vs a plain renewal that
    // reuses them). Flag it on top of the prior-decision text, e.g.
    // "Renewal — info updated" / "Previously denied — info updated".
    const infoUpdated = latest?.kind === "MODIFIED";
    const changeBadge = priorMeta
        ? { text: priorMeta.text + (infoUpdated ? " — info updated" : ""), color: priorMeta.color }
        : infoUpdated
            ? { text: "Info updated", color: "blue" }
            : null;
    // "Previously dispositioned" note the board sent to staff — only APPROVE sets a
    // sharedNote. When present on a renewal, offer to re-use it (gated by a radio).
    const priorNote = prior?.sharedNote?.trim() || null;
    const choice = latest ? noteChoice[latest.id] : undefined;
    const needsChoice = pending && !!priorNote;
    // A renewal whose prior approval lapsed: how long it sat expired before
    // this resubmission. A long lapse means it's almost a fresh disclosure —
    // the days from the approval's last day to the resubmission are the age.
    const lapsedDays =
        prior?.decision === "APPROVE" && prior.reviewBy && latest
            ? daysBetween(reviewDay(latest.createdAt, timeZone), reviewDay(prior.reviewBy, timeZone))
            : null;
    // Conflict of interest: the server's check against the viewer's household contacts,
    // and the household and identity legs of the same rule, which need no contacts.
    const adult: TrustedAdultIdentity = {
        personId: ta.trustedAdultPerson?.id,
        personHouseholdId: ta.trustedAdultPerson?.householdId,
        email: ta.trustedAdultEmail,
        phone: ta.trustedAdultPhone,
    };
    const isSelf = serverConflict === true || isTrustedAdultConflict({
        actorParticipantId: user?.id,
        actorHouseholdId: user?.householdId,
        actorHouseholdContacts: [],
        taHouseholdId: ta.household?.id,
        adult,
        proposed: latest ? { email: latest.proposedEmail, phone: latest.proposedPhone } : null,
    });
    const unconfirmed = isSelf
        ? null
        : cannotConfirmNoConflict(adult)
            ? "this adult has only a name on file, so the app can't tell whether they are in your household."
            : conflictCheckFailed
                ? "the check against your household didn't load. Reload to try again."
                : null;
    // The adult holds a live approval (mirrors /operational: an unexpired approval =
    // still authorized). Then denying a pending review is ambiguous — reject just this
    // submission, or the adult outright — so the board gets both "Deny" (approval
    // stands) and "Deny & Revoke". A revoked latest review still offers Revoke.
    const hasLivePriorApproval = ta.reviews.some((r) => isAuthorizedApproval(r, now, timeZone));
    // No decision until the server has checked this link against the viewer's household.
    const unchecked = serverConflict === undefined;
    return (
        <Card withBorder radius="md" padding="md">
            <Group gap="xs">
                <Text fw={600}>{ta.household?.name || `Household ${ta.household?.id}`}</Text>
                <Text c="dimmed">→</Text>
                <Text>{adultName}</Text>
                <Badge color={STATUS_COLORS[status] ?? "gray"}>{label(status)}</Badge>
                {changeBadge && <Badge variant="filled" color={changeBadge.color}>{changeBadge.text}</Badge>}
            </Group>
            <TrustedAdultContact phone={ta.trustedAdultPhone} email={ta.trustedAdultEmail} />
            {unconfirmed && (
                <Text size="sm" c="orange" mt={4}>
                    Can&apos;t confirm no conflict: {unconfirmed}
                </Text>
            )}
            <Text size="sm" mt={6}><b>Family context (board only):</b> {ta.familyContext}</Text>
            {showsProposal && (
                <Card withBorder radius="sm" padding="xs" mt={6} bg="var(--mantine-color-blue-light)">
                    <Text size="sm" fw={600} c="blue">
                        {denied ? "Proposed changes: denied, not in effect" : "Proposed changes — not in effect until you approve"}
                    </Text>
                    <Text size="sm">Name: {latest.proposedName}</Text>
                    <TrustedAdultContact phone={latest.proposedPhone} email={latest.proposedEmail} />
                    <Text size="sm">Context: {latest.proposedContext}</Text>
                    {!denied && (
                        <Text size="xs" c="dimmed" mt={2}>The facts above are the family&apos;s current record; these replace them on approval.</Text>
                    )}
                </Card>
            )}
            {latest?.familyReply && (
                <Text size="sm" mt={6}><b>Family&apos;s reply to your question:</b> {latest.familyReply}</Text>
            )}
            {latest?.sharedNote && (
                <Text size="sm" c="teal" mt={2}>Shared note (keyholders/program leads): {latest.sharedNote}</Text>
            )}
            {ta.household?.householdMembers?.length ? (
                <Text size="xs" c="dimmed" mt={2}>
                    Leads: {ta.household.householdMembers.map((p) => p.name || p.email).join(", ")}
                </Text>
            ) : null}
            {latest?.reviewBy && (
                <Text size="xs" c="dimmed" mt={2}>Review by {reviewDay(latest.reviewBy, timeZone)}</Text>
            )}
            {lapsedDays !== null && lapsedDays > 0 && (
                <Text size="xs" c={lapsedDays > 365 ? "orange" : "dimmed"} mt={2}>
                    Prior approval expired {reviewDay(prior!.reviewBy!, timeZone)} · lapsed {lapsedDays} day{lapsedDays === 1 ? "" : "s"} before this resubmission
                    {lapsedDays > 365 ? " — treat as near-new" : ""}
                </Text>
            )}
            <Text size="xs" c="dimmed" mt={2}>
                Disclosed {reviewDay(ta.createdAt, timeZone)}
            </Text>

            {pending && latest && (
                <ReviewDecisionControls
                    adultName={adultName}
                    latest={latest}
                    priorNote={priorNote}
                    choice={choice}
                    needsChoice={needsChoice}
                    sharedVal={sharedVal}
                    isSelf={isSelf}
                    unchecked={unchecked}
                    hasLivePriorApproval={hasLivePriorApproval}
                    busyId={busyId}
                    setShared={setShared}
                    setNoteChoice={setNoteChoice}
                    decide={decide}
                    openPrompt={openPrompt}
                />
            )}

            {latest && !pending && (status !== "REVOKED" || hasLivePriorApproval) && (
                <OverrideControls
                    adultName={adultName}
                    latest={latest}
                    status={status}
                    resettable={resettable}
                    isSelf={isSelf}
                    unchecked={unchecked}
                    hasLivePriorApproval={hasLivePriorApproval}
                    busyId={busyId}
                    override={override}
                    openPrompt={openPrompt}
                />
            )}
        </Card>
    );
}
