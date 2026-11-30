"use client";

import { useState } from "react";
import { useSession } from "next-auth/react";
import { Card, Checkbox, Container, Stack, Text, Textarea, Title } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { LoadError, showSuccess } from "@checkin/component-ui";
import { modals } from "@mantine/modals";
import { type AlertTone } from "@/components/admin/AlertBanner";
import { useLoad } from "@/lib/api";
import { notifyNavRefresh } from "@/lib/nav-refresh";

import { PageLoader } from "@/components/ui/PageLoader";
import { ApprovedList } from "./ApprovedList";
import { QueueCard } from "./QueueCard";
import { RejectedList } from "./RejectedList";
import { applicantLabel, approvalsSoFar, personName, type QueueItem } from "./reviewQueue";

export default function MembershipReviewPage() {
  const { data: session, status: sessionStatus } = useSession();
  const canReset = !!session?.user?.isBoardMember;
  // No h1 here: this page always renders inside the Membership Ops layout, whose
  // tab bar already labels it.
  const { data, error: loadError, status: loadStatus, reload } = useLoad<{ queue?: QueueItem[] }>(
    sessionStatus === "authenticated" ? "/api/membership/reviews" : null,
  );
  const queue = data?.queue ?? [];
  const [busyId, setBusyId] = useState<number | null>(null);
  const [volunteer, setVolunteer] = useState<Record<number, boolean>>({});
  const [reviewNotes, setReviewNotes] = useState<Record<number, string>>({});
  // processId -> the lead this reviewer picked on a review that names nobody yet.
  const [subjects, setSubjects] = useState<Record<number, number>>({});
  // Tagged with the acting row's processId so the result renders in that card, not off-screen at page top.
  const [message, setMessage] = useState<{ processId: number; text: string; tone: AlertTone } | undefined>();
  const [showMine, setShowMine] = useState(false);
  // Reviews this reviewer already approved that have not cleared.
  const { data: mineAnswer, error: mineError, reload: reloadMine } = useLoad<{ queue?: QueueItem[] }>(showMine ? "/api/membership/reviews?mine=1" : null);
  const [showRejected, setShowRejected] = useState(false);
  // Blocked reviews whose rejection is this reviewer's.
  const { data: rejectedAnswer, error: rejectedError, reload: reloadRejected } = useLoad<{ queue?: QueueItem[] }>(showRejected ? "/api/membership/reviews?rejected=1" : null);

  const changeToApprove = async (processId: number) => {
    setBusyId(processId);
    try {
      const res = await fetch("/api/membership/reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ processId, result: "APPROVE" }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showSuccess("Your answer is now an approval. The review needs one more reviewer to clear.");
        notifyNavRefresh();
      } else {
        notifications.show({ color: "red", message: data.error || "Could not change your answer.", autoClose: false });
      }
      reload();
      reloadRejected();
    } catch {
      notifications.show({ color: "red", message: "Network error.", autoClose: false });
    } finally {
      setBusyId(null);
    }
  };

  // Changing a rejection starts the review over: every earlier decision is discarded
  // and this approval is the first of the two it needs again.
  const confirmChangeToApprove = (item: QueueItem) =>
    modals.openConfirmModal({
      title: "Change your rejection to an approval?",
      children: (
        <Text size="sm">
          This discards every decision recorded on <strong>{applicantLabel(item)}</strong>&apos;s review,
          your rejection included, and records your approval as the first of two. Another
          independent reviewer must still approve before the check clears.
        </Text>
      ),
      labels: { confirm: "Change to approve", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => changeToApprove(item.id),
    });

  const resetReview = async (processId: number, reason: string, wrongPerson: boolean, closeAsWrongPerson = false) => {
    setBusyId(processId);
    try {
      const res = await fetch("/api/membership-ops/applications/review-override", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ processId, action: "reset", reason, wrongPerson, closeAsWrongPerson }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showSuccess(closeAsWrongPerson ? "Review closed as opened for the wrong person." : "Review started over — reviewers have been notified.");
        // A repeated reset passes the server's check once the review is open, so the row stays busy until it re-reads.
        await Promise.all([reload(), reloadMine()]);
        notifyNavRefresh();
      } else {
        notifications.show({ color: "red", message: data.error || "Could not reset this review.", autoClose: false });
        await Promise.all([reload(), reloadMine()]);
      }
    } catch {
      notifications.show({ color: "red", message: "Network error.", autoClose: false });
    } finally {
      setBusyId(null);
    }
  };

  const confirmReset = (item: QueueItem) => {
    let reason = "";
    let wrongPerson = false;
    const modalId = modals.openConfirmModal({
      title: "Start this background-check review over?",
      children: (
        <Stack gap="xs">
          <Text size="sm">
            This discards all {item._count.attestations} approval(s) recorded for{" "}
            <strong>{applicantLabel(item)}</strong> — yours included — and asks the reviewers to start
            again. The check has not cleared, so nothing else changes.
          </Text>
          <Textarea label="Reason" required autosize minRows={2} onChange={(e) => { reason = e.currentTarget.value; }} />
          {item.requestedForHousehold && item.subjectPerson && (
            <Checkbox
              label="The review names the wrong person — the next reviewer names again"
              onChange={(e) => { wrongPerson = e.currentTarget.checked; }}
            />
          )}
        </Stack>
      ),
      labels: { confirm: "Start over", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      closeOnConfirm: false,
      onConfirm: () => {
        if (!reason.trim()) {
          notifications.show({ color: "red", message: "A reason is required to start a review over.", autoClose: false });
          return;
        }
        modals.close(modalId);
        resetReview(item.id, reason.trim(), wrongPerson);
      },
    });
  };

  // B27: the Board closes a review opened for the wrong person; its decisions stay on record and stop counting.
  const confirmCloseWrongPerson = (item: QueueItem) => {
    let reason = "";
    const modalId = modals.openConfirmModal({
      title: "Close this check review as opened for the wrong person?",
      children: (
        <Stack gap="xs">
          <Text size="sm">
            This closes the review of <strong>{applicantLabel(item)}</strong>. Its decisions stay on record
            against it but no longer count against anyone. The Board can reopen it.
          </Text>
          <Textarea label="Reason" required autosize minRows={2} onChange={(e) => { reason = e.currentTarget.value; }} />
        </Stack>
      ),
      labels: { confirm: "Close review", cancel: "Cancel" },
      confirmProps: { color: "red" },
      closeOnConfirm: false,
      onConfirm: () => {
        if (!reason.trim()) {
          notifications.show({ color: "red", message: "A reason is required to close a review as opened for the wrong person.", autoClose: false });
          return;
        }
        modals.close(modalId);
        resetReview(item.id, reason.trim(), false, true);
      },
    });
  };

  const undoApproval = async (processId: number, reason: string) => {
    setBusyId(processId);
    try {
      const res = await fetch("/api/membership/reviews/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ processId, reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showSuccess("Your approval was withdrawn. The review is waiting for reviewers again.");
        notifyNavRefresh();
      } else {
        notifications.show({ color: "red", message: data.error || "Could not undo your approval.", autoClose: false });
      }
      reload();
      reloadMine();
    } catch {
      notifications.show({ color: "red", message: "Network error.", autoClose: false });
    } finally {
      setBusyId(null);
    }
  };

  const confirmUndo = (item: QueueItem) => {
    let reason = "";
    const modalId = modals.openConfirmModal({
      title: "Undo your approval?",
      children: (
        <Stack gap="xs">
          <Text size="sm">
            This withdraws your approval of <strong>{applicantLabel(item)}</strong>. The review goes back
            to waiting for two approvals. The person it names stays named.
          </Text>
          <Textarea label="Reason" required autosize minRows={2} onChange={(e) => { reason = e.currentTarget.value; }} />
        </Stack>
      ),
      labels: { confirm: "Undo my approval", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      closeOnConfirm: false,
      onConfirm: () => {
        if (!reason.trim()) {
          notifications.show({ color: "red", message: "A reason is required to undo an approval.", autoClose: false });
          return;
        }
        modals.close(modalId);
        undoApproval(item.id, reason.trim());
      },
    });
  };

  const dismissReview = async (processId: number, reason: string) => {
    setBusyId(processId);
    try {
      const res = await fetch("/api/membership/reviews/dismiss", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ processId, reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        notifications.show({ message: "Dismissed: the check is no longer marked started." });
        notifyNavRefresh();
      } else {
        notifications.show({ color: "red", message: data.error || "Could not dismiss this check review.", autoClose: false });
      }
      reload();
    } catch {
      notifications.show({ color: "red", message: "Network error.", autoClose: false });
    } finally {
      setBusyId(null);
    }
  };

  const confirmDismiss = (item: QueueItem) => {
    let reason = "";
    const modalId = modals.openConfirmModal({
      title: "Dismiss: opened by mistake",
      children: (
        <Stack gap="xs">
          <Text size="sm">
            This undoes the &quot;check started&quot; mark on <strong>{applicantLabel(item)}</strong>. It decides
            nothing: no approval, no rejection. Check the background-check tool first.
          </Text>
          <Textarea label="Reason" required autosize minRows={2} onChange={(e) => { reason = e.currentTarget.value; }} />
        </Stack>
      ),
      labels: { confirm: "Dismiss", cancel: "Cancel" },
      closeOnConfirm: false,
      onConfirm: () => {
        if (!reason.trim()) {
          notifications.show({ color: "red", message: "A reason is required to dismiss a check review.", autoClose: false });
          return;
        }
        modals.close(modalId);
        dismissReview(item.id, reason.trim());
      },
    });
  };

  const submit = async (processId: number, result: "APPROVE" | "REJECT") => {
    if (result === "REJECT" && !reviewNotes[processId]?.trim()) return;
    setBusyId(processId);
    setMessage(undefined);
    try {
      const res = await fetch("/api/membership/reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ processId, result, isMarkedVolunteerFamily: !!volunteer[processId], note: reviewNotes[processId]?.trim() || undefined, subjectPersonIds: subjectIdsFor(processId) }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        showSuccess(result === "APPROVE" ? "Attestation recorded — thank you." : "Recorded. The board has been notified.");
        setSubjects((s) => { const next = { ...s }; delete next[processId]; return next; });
        reload();
        notifyNavRefresh();
      } else if (data.code === "already_attested") {
        notifications.show({ color: "red", message: data.error || "Already attested.", autoClose: false });
        reload();
      } else {
        setMessage({ processId, text: data.error || "Could not record your attestation.", tone: "error" });
      }
    } catch {
      notifications.show({ color: "red", message: "Network error.", autoClose: false });
    } finally {
      setBusyId(null);
    }
  };

  // The person this reviewer is deciding on — the named one, else the lead they picked.
  const chosenSubject = (item: QueueItem) => item.subjectPerson?.id ?? subjects[item.id] ?? null;

  const pickSubject = (processId: number, personId: number) =>
    setSubjects((s) => ({ ...s, [processId]: personId }));

  // A review with no person yet takes the picked lead on approve and reject alike.
  const subjectIdsFor = (processId: number) => {
    const item = queue.find((q) => q.id === processId);
    const picked = item && !item.subjectPerson ? subjects[processId] : undefined;
    return picked === undefined ? [] : [picked];
  };

  // Attesting is a one-click, two-of-two decision, and the SECOND approval
  // completes the clearance — stamping the named adult, opening payment or activating, and
  // emailing the family. Confirm both actions, and say what the click actually does
  // rather than "are you sure?", which trains people to click through.
  const confirmSubmit = (item: QueueItem, result: "APPROVE" | "REJECT") => {
    const who = applicantLabel(item);
    // Either kind clears on its second counted approval.
    const clearing = result === "APPROVE" && approvalsSoFar(item) >= 1;
    modals.openConfirmModal({
      title: result === "REJECT" ? "Reject this background check?" : clearing ? "Approve the background check clearance?" : "Record your attestation?",
      children: (
        <Text size="sm">
          {result === "REJECT" ? (
            <>
              This records a rejection of {personName(item, chosenSubject(item)!)}&apos;s background check,
              which holds <strong>{who}</strong>&apos;s membership and notifies the board. The
              applicant is not told the reason.
            </>
          ) : clearing ? (
            <>
              You are the second reviewer for <strong>{who}</strong>. Attesting completes the clearance and
              records it against {personName(item, chosenSubject(item)!)}. If their household is waiting
              on this check, payment opens (or the membership activates if the fee is already paid) and the
              family is emailed. It cannot be undone.
            </>
          ) : (
            <>
              This records your approval of {personName(item, chosenSubject(item)!)}&apos;s background check.
              A second reviewer must also approve the same person before the clearance completes.
            </>
          )}
        </Text>
      ),
      labels: { confirm: result === "REJECT" ? "Reject" : clearing ? "Attest — approve the clearance" : "Attest", cancel: "Cancel" },
      confirmProps: { color: result === "REJECT" ? "red" : clearing ? "orange" : undefined },
      onConfirm: () => submit(item.id, result),
    });
  };

  if (sessionStatus === "loading" || (sessionStatus === "authenticated" && data === null && !loadError && loadStatus !== 403)) {
    return <PageLoader />;
  }

  if (loadStatus === 403 || sessionStatus === "unauthenticated") {
    return (
      <Container size="xs" py="xl">
        <Card withBorder radius="md" padding="xl" ta="center">
          <Title order={2}>Background-check review</Title>
          <Text c="dimmed" my="md">This area is for background-check reviewers only.</Text>
        </Card>
      </Container>
    );
  }

  return (
    <Container size="md" pb="md">
      <Text c="dimmed">
        Review each background check on Averity, then decide below. A review covers one adult. When a
        household asked for the check, the first reviewer names the person whose report they read, on
        an approval or a rejection, and the check is recorded against them and nobody else. Two
        independent reviewers must approve. If anything is concerning, choose <strong>Reject</strong> —
        the board is notified and the applicant is not told the reason. If the named person is wrong,
        ask the board to start the review over.
      </Text>

      <Checkbox
        mt="md"
        checked={showMine}
        onChange={(e) => setShowMine(e.currentTarget.checked)}
        label="Show incomplete reviews I've already approved"
      />

      <Checkbox
        mt="xs"
        checked={showRejected}
        onChange={(e) => setShowRejected(e.currentTarget.checked)}
        label="Show blocked reviews I rejected"
      />

      {showRejected && (
        <RejectedList
          rejectedAnswer={rejectedAnswer}
          rejectedError={rejectedError}
          reloadRejected={reloadRejected}
          busyId={busyId}
          onChangeToApprove={confirmChangeToApprove}
        />
      )}

      {showMine && (
        <ApprovedList
          mineAnswer={mineAnswer}
          mineError={mineError}
          reloadMine={reloadMine}
          busyId={busyId}
          canReset={canReset}
          onUndo={confirmUndo}
          onReset={confirmReset}
          onCloseWrongPerson={confirmCloseWrongPerson}
        />
      )}

      {loadError && <Stack mt="md"><LoadError what="the review queue" message={loadError} onRetry={reload} /></Stack>}

      {data === null ? null : queue.length === 0 ? (
        <Card withBorder radius="md" padding="xl" ta="center" mt="md">
          <Text c="dimmed">Nothing awaiting your review right now.</Text>
        </Card>
      ) : (
        <Stack mt="md">
          {queue.map((item) => (
            <QueueCard
              key={item.id}
              item={item}
              busyId={busyId}
              pickedSubject={subjects[item.id]}
              chosenSubject={chosenSubject(item)}
              volunteer={!!volunteer[item.id]}
              note={reviewNotes[item.id]}
              message={message?.processId === item.id ? message : undefined}
              onPick={(personId) => pickSubject(item.id, personId)}
              onVolunteer={(checked) => setVolunteer((v) => ({ ...v, [item.id]: checked }))}
              onNote={(value) => setReviewNotes((n) => ({ ...n, [item.id]: value }))}
              onApprove={() => confirmSubmit(item, "APPROVE")}
              onReject={() => confirmSubmit(item, "REJECT")}
              onDismiss={() => confirmDismiss(item)}
            />
          ))}
        </Stack>
      )}
    </Container>
  );
}
