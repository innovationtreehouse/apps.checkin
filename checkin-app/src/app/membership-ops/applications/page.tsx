"use client";

import { useCallback, useEffect, useRef, useState, Suspense } from "react";
import { Button, Card, Center, Loader, Stack, Switch, Text } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { errorMessage, HttpError, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { useSession } from "next-auth/react";
import { api, useLoad } from "@/lib/api";
import { sharesHousehold } from "@/lib/conflictOfInterest";
import { PageLoader } from "@/components/ui/PageLoader";
import { useStatusFilter } from "@/components/StatusFilter";
import { grantableYears } from "@/lib/programYear";
import { useMembershipYearBoundary, YearBoundaryError } from "@/app/program-ops/ProgramYearField";
import { useOrgTime } from "@/components/TimezoneProvider";
import { NOT_RENEWING, processLabel, reopenRefusal, statusLabel, type ProcessRow } from "./applicationRows";
import { ApplicationCard, applicationAnchor, linkedApplicationId, type ApplicationActions } from "./ApplicationCard";
import { ApplicationsLegend } from "./ApplicationsLegend";
import { CertifyDialog } from "./CertifyDialog";
import { RefundDialog } from "./RefundDialog";
import { UndecidedRejections } from "./UndecidedRejections";
import { MembershipProductChips } from "@/components/membership/MembershipProductChips";

export default function AdminMembershipPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <ApplicationsBoard />
    </Suspense>
  );
}

function ApplicationsBoard() {
  const { data: session } = useSession();
  const me = session?.user;
  // Conflict of interest: no actor may advance/certify/reset their OWN household's
  // application (mirrors the server guards in certifyPaymentPlan, boardResetReview and
  // the EXTERNAL-phase route).
  // The disabled state is UX only — the server is the real enforcement.
  const ownHousehold = (r: ProcessRow) =>
    [r.orgMembership?.householdId, r.subjectPerson?.householdId, r.requestedForHouseholdId].some((h) => sharesHousehold(me?.householdId, h ?? null));
  const [busyId, setBusyId] = useState<number | null>(null);
  const { active, toggle, clear } = useStatusFilter();
  const [certifyOpened, { open: openCertify, close: closeCertify }] = useDisclosure(false);
  const [pendingCertify, setPendingCertify] = useState<number | null>(null);
  const [certifyReason, setCertifyReason] = useState("");
  const [certifyYear, setCertifyYear] = useState<number | null>(null);
  const [certifyAcknowledged, setCertifyAcknowledged] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const yearBoundary = useMembershipYearBoundary(true);
  const { today: orgToday } = useOrgTime();
  const boundary = yearBoundary.boundary;
  const [refundOpened, { open: openRefund, close: closeRefund }] = useDisclosure(false);
  const [pendingRefund, setPendingRefund] = useState<number | null>(null);
  const [refundReason, setRefundReason] = useState("");

  const { data, error: loadError, reload } = useLoad<{ processes?: ProcessRow[] }>(
    `/api/membership-ops/applications${showArchived ? "?archived=1" : ""}`,
  );
  const rows = data?.processes ?? [];
  // Reopen is refused while the household has another open application, which the closed list can't show.
  const openList = useLoad<{ processes?: ProcessRow[] }>(showArchived ? "/api/membership-ops/applications" : null);
  const openRows = openList.data?.processes ?? [];
  const reloadLists = () => Promise.all([reload(), ...(showArchived ? [openList.reload()] : [])]);
  const certifyRow = rows.find((r) => r.id === pendingCertify) ?? null;

  // The row stays busy until the list re-reads, so a second click can't act on a stale row. A 409 means the
  // row changed under the board, so it re-reads too.
  const post = async (processId: number, path: string, body: Record<string, unknown>, done: string) => {
    setBusyId(processId);
    try {
      await api(path.startsWith("/") ? path : `/api/membership-ops/applications/${path}`, { method: "POST", body: JSON.stringify({ processId, ...body }) });
      showSuccess(done);
      await reloadLists();
    } catch (e) {
      // The title names the application, since the message sits away from its row.
      const row = rows.find((r) => r.id === processId);
      showError(errorMessage(e), { key: `application-${processId}`, title: row ? processLabel(row) : `Application #${processId}` });
      if (e instanceof HttpError && e.status === 409) await reloadLists();
    } finally {
      setBusyId(null);
    }
  };

  const act = (processId: number, action: string) => post(processId, "external", { action }, "Updated.");
  const cancelSignature = (processId: number, reason: string) =>
    post(processId, "external", { action: "cancel-signature", reason }, "Signature cancelled. The household can sign again.");
  const resetReview = (processId: number, reason: string, wrongPerson: boolean) =>
    post(processId, "review-override", { action: "reset", reason, wrongPerson }, "Sent back for re-review.");
  const releaseApplication = (processId: number, reason: string) =>
    post(processId, "review-override", { action: "release", reason }, "Released — the application moves on.");
  const closeWrongPerson = (processId: number, reason: string) =>
    post(processId, "review-override", { action: "reset", reason, closeAsWrongPerson: true }, "Closed as opened for the wrong person.");
  const reopenWrongPerson = (processId: number, reason: string) =>
    post(processId, "review-override", { action: "reopen", reason }, "Check review reopened.");
  const archive = (processId: number) => post(processId, "archive", {}, "Application closed.");
  const markLeadCheckStarted = (processId: number, personId: number) =>
    post(processId, "/api/membership-audit/person-bg", { personId }, "Check marked started.");
  const dismissReview = (processId: number, reason: string) =>
    post(processId, "/api/membership/reviews/dismiss", { reason }, "Dismissed: the check is no longer marked started.");

  // Board reopen of a closed application — the server restores the step it was
  // closed from, or refuses with the reason.
  const unarchive = (processId: number) => post(processId, "unarchive", {}, "Application reopened.");
  const certify = (processId: number, reason: string, year: number, acknowledgeYearMismatch: boolean) =>
    post(processId, "certify-payment", { reason, year, acknowledgeYearMismatch }, "Certified — membership activated.");
  const recordRefund = (processId: number, reason: string) => post(processId, "refund", { reason }, "Refund recorded.");

  const handleRefund = (processId: number) => {
    setPendingRefund(processId);
    setRefundReason("");
    openRefund();
  };

  const confirmRefund = async () => {
    if (pendingRefund === null || !refundReason.trim()) return;
    closeRefund();
    const processId = pendingRefund;
    setPendingRefund(null);
    await recordRefund(processId, refundReason.trim());
  };

  const handleCertify = (processId: number) => {
    setPendingCertify(processId);
    setCertifyReason("");
    setCertifyYear(null);
    setCertifyAcknowledged(false);
    openCertify();
  };

  const confirmCertify = async () => {
    if (pendingCertify === null || !certifyReason.trim() || certifyYear === null) return;
    closeCertify();
    const processId = pendingCertify;
    const reason = certifyReason.trim();
    setPendingCertify(null);
    await certify(processId, reason, certifyYear, certifyAcknowledged);
  };

  const actions: ApplicationActions = {
    act, cancelSignature, resetReview, releaseApplication, closeWrongPerson, reopenWrongPerson, archive, unarchive,
    markLeadCheckStarted, dismissReview, handleCertify, handleRefund,
  };

  const visibleRows = rows.filter((r) => showArchived || !active || (active === NOT_RENEWING ? r.notRenewing : r.status === active));

  // A cross-link clears a status filter that hides its target, then scrolls to it and highlights it briefly.
  const [highlight, setHighlight] = useState<{ id: number } | null>(null);
  const pendingScroll = useRef<number | null>(null);
  const jump = useCallback((id: number) => {
    if (!visibleRows.some((r) => r.id === id)) clear();
    pendingScroll.current = id;
    setHighlight({ id });
  }, [visibleRows, clear]);
  // Runs again once a cleared filter has rendered the target.
  useEffect(() => {
    const id = pendingScroll.current;
    const card = id === null ? null : document.getElementById(applicationAnchor(id));
    if (!card) return;
    pendingScroll.current = null;
    card.scrollIntoView({ behavior: "smooth", block: "center" });
    card.focus({ preventScroll: true });
  }, [highlight, active]);
  // A link from another page names an application in the hash; a closed one is on the closed list.
  // The closed list is asked for at most once, so unticking it while it loads is never undone.
  const linked = useRef<{ id: number; closedAsked: boolean } | null | undefined>(undefined);
  useEffect(() => {
    if (!data) return;
    if (linked.current === undefined) {
      const id = linkedApplicationId(window.location.hash);
      linked.current = id === null ? null : { id, closedAsked: false };
    }
    const target = linked.current;
    if (target === null) return;
    if ((data.processes ?? []).some((r) => r.id === target.id)) {
      linked.current = null;
      jump(target.id);
    } else if (target.closedAsked || showArchived) {
      linked.current = null;
    } else {
      linked.current = { id: target.id, closedAsked: true };
      setShowArchived(true);
    }
  }, [data, showArchived, jump]);
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(null), 2000);
    return () => clearTimeout(timer);
  }, [highlight]);

  return (
    <Stack>
      <MembershipProductChips />
      <Text c="dimmed">
        In-flight applications. Use the manual controls below to confirm the contract was signed
        or to mark a lead&apos;s background check started. (The contract is also confirmed
        automatically once the Zoho webhook is configured.)
      </Text>

      <Switch
        label="Show closed applications"
        checked={showArchived}
        onChange={(e) => setShowArchived(e.currentTarget.checked)}
      />

      {me?.isBoardMember && !showArchived && (
        <UndecidedRejections rows={rows.filter((r) => !ownHousehold(r))} busyId={busyId} onJump={jump} resetReview={resetReview} />
      )}

      <ApplicationsLegend rows={rows} active={active} toggle={toggle} clear={clear} showArchived={showArchived} />

      {loadError && <LoadError what="applications" message={loadError} onRetry={reload} />}
      {openList.error && <LoadError what="open applications" message={openList.error} onRetry={openList.reload} />}
      <YearBoundaryError load={yearBoundary} />

      {data === null ? (
        !loadError && <Center py="xl"><Loader /></Center>
      ) : rows.length === 0 ? (
        <Card withBorder radius="md" padding="xl" ta="center">
          <Text c="dimmed">{showArchived ? "No closed applications." : "No in-flight membership applications."}</Text>
        </Card>
      ) : visibleRows.length === 0 ? (
        <Card withBorder radius="md" padding="xl" ta="center">
          <Stack align="center" gap="xs">
            <Text c="dimmed">
              No applications in {statusLabel(active as string)} — clear the filter to see everything.
            </Text>
            <Button size="xs" variant="light" onClick={clear}>Clear filter</Button>
          </Stack>
        </Card>
      ) : (
        <Stack>
          {visibleRows.map((r) => (
            <ApplicationCard
              key={r.id}
              r={r}
              rows={rows}
              isBoardMember={!!me?.isBoardMember}
              busy={busyId === r.id}
              ownHousehold={ownHousehold(r)}
              active={active}
              toggle={toggle}
              showArchived={showArchived}
              reopenRefusal={showArchived ? reopenRefusal(r, openRows, boundary, orgToday()) : null}
              highlighted={highlight?.id === r.id}
              onJump={jump}
              actions={actions}
            />
          ))}
        </Stack>
      )}

      <CertifyDialog
        opened={certifyOpened}
        onClose={closeCertify}
        reason={certifyReason}
        onReasonChange={setCertifyReason}
        years={grantableYears(boundary, orgToday())}
        year={certifyYear}
        onYearChange={(y) => { setCertifyYear(y); setCertifyAcknowledged(false); }}
        appliedFor={certifyRow?.membershipYear ?? null}
        acknowledged={certifyAcknowledged}
        onAcknowledge={setCertifyAcknowledged}
        onConfirm={confirmCertify}
      />
      <RefundDialog opened={refundOpened} onClose={closeRefund} reason={refundReason} onReasonChange={setRefundReason} onConfirm={confirmRefund} />
    </Stack>
  );
}
