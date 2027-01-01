"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ConfirmButton, showError, showSuccess, showWarning, useOrgTimeFormat, useOrgTimeZone, useViewer } from "@checkin/component-ui";
import { Alert, Anchor, Badge, Button, Group, Mark, Modal, Paper, Stack, Table, Text, Textarea, TextInput, Title } from "@mantine/core";
import DonationFields, { donorInput, NO_DONATION } from "../components/DonationFields";
import DuplicateCompare, { type CompareReceipt } from "../components/DuplicateCompare";
import ReceiptFile from "../components/ReceiptFile";
import { useRotation } from "../components/useRotation";
import ReceiptEditor from "../components/ReceiptEditor";
import { CONFIRM_AS_READ, confirmedByReimbursee, DollarTotal } from "../components/ConfirmationList";
import { api, BASE, errorMessage, outcomeSteps, receiptStateLabel, send, showFlowFailed, useLoad, useRoles, type ReceiptListRow } from "../components/api";
import { formatCents } from "@checkin/money";
import { draftBalance, draftCurrency, draftMath, draftProblem, draftTooLong, draftedReceipt, EMPTY_DRAFT, hasTypedDetails, isDirty, parseCents, planSave, toDollars, type Draft, type ServerLine } from "../components/receiptDraft";
import { returnQueue, reviewDetailHref, reviewHref } from "../components/reviewQueue";
import { useReceipts } from "../components/useReceipts";
import { RECEIPT_CONFIRM_NAV } from "../nav";
import { isReadingAction, type ReceiptAuditAction } from "../lib/auditActions";
import { day, describeShort, REJECTED_AS_COPY } from "../lib/describeReceipt";
import type { DuplicateGroup } from "../lib/duplicateGroup";
import { missingDetails } from "../lib/missingDetails";
import { MAX_REASON, MAX_REJECT_REASON, reasonError } from "../lib/reasonLimits";
import { shownFigures } from "../lib/shownFigures";
import { OCR_OFF_NOTE } from "../lib/ocrOff";
import { OCR_DELAYED } from "../lib/ocrAllowance";
import AllowanceReset from "../components/AllowanceReset";
import ReadingNotice, { READING_STATES } from "../components/ReadingNotice";
import { describeCorrection, submitterCorrections, type SubmitterCorrection } from "../lib/submitterCorrections";

const REVIEW_REASON_LABELS: Record<string, string> = {
  tax: "tax was charged",
  old_date: "the receipt is older than the age limit",
  future_date: "the receipt is dated in the future",
  submitter_correction: "the submitter changed the tax or date",
  foreign_currency: "it is not in US dollars",
};

/** Marks a value that is a reason the receipt is in finance review. */
function Flagged({ on, children }: { on: boolean; children: React.ReactNode }) {
  return on ? <Mark color="red">{children}</Mark> : <>{children}</>;
}

interface Receipt extends ReceiptListRow {
  mimeType: string;
  rotation: number;
  taxCents: number | null;
  shippingCents: number | null;
  tipCents: number | null;
  feeCents?: number | null;
  discountCents: number | null;
  reimbursementFor?: string | null;
  fileHash?: string;
  receiptNumber?: string | null;
  orderNumber?: string | null;
  financialReviewReasons: string[];
  lineItems: ServerLine[];
  /** The viewer's own other copy of this receipt; never another person's. */
  duplicateNotice?: { matchId: string; uploadedAt: string } | null;
}

/** The single-receipt read: the receipt, and why its outcome email is stuck when the viewer may see it. */
interface ReceiptRead {
  ReceiptView: Receipt;
  ReceiptOutcomeNoticeView?: { failureReason: string | null } | null;
}

interface AuditRow {
  id: number;
  action: string;
  userId: number | null;
  username: string | null;
  fieldChanged: string | null;
  valueBefore: string | null;
  valueAfter: string | null;
  changedAt: string;
}

/** How a submitter's correction to a field reads beside it: "entered by the submitter", or the earlier value. */
function correctionNote(c: SubmitterCorrection | undefined): string {
  if (!c) return "";
  return c.kind === "entered" ? " (entered by the submitter)" : ` (the submitter changed it from ${c.before})`;
}

const STEP_COLOR = { done: "green", refused: "red", waiting: "gray" } as const;

/** What happened to a finalized receipt's purchase after it left the receipt system. */
function PurchaseOutcomePanel({ receipt }: { receipt: Receipt }) {
  const steps = outcomeSteps(receipt.purchaseOutcome);
  if (steps.length === 0) return null;
  return (
    <Paper withBorder p="sm">
      <Text fw={500} mb="xs">What happened next</Text>
      <Stack gap={4}>
        {steps.map((step) => (
          <div key={step.label}>
            <Badge variant="light" color={STEP_COLOR[step.tone]}>{step.label}</Badge>
            {step.notes.map((note) => (
              <Text key={note} size="sm" mt={2}>{note}</Text>
            ))}
          </div>
        ))}
      </Stack>
    </Paper>
  );
}

const EDITABLE = new Set(["ocr_queued", "ocr_failed", "validation_failed", "submitter_review"]);

const REIMBURSED_HINT = "A donation is never reimbursed. Turn off reimbursement first.";

/**
 * The uploader marks or clears a donation. The submitter's view carries no donor name, so a saved
 * donor is not shown and changing it means naming the donor again.
 */
function DonationPanel({ receipt, onSaved }: { receipt: Receipt; onSaved: () => void }) {
  const [donation, setDonation] = useState({ ...NO_DONATION, isInKind: receipt.isInKind });
  const [touched, setTouched] = useState(false);
  const donor = donation.isInKind ? donorInput(donation) : null;
  const save = async () => {
    const body = donation.isInKind ? { isInKind: true, donor } : { isInKind: false };
    if (await send(`/${receipt.id}/in-kind`, "PUT", body, "Donation saved", "Couldn't change the donation")) {
      setTouched(false);
      onSaved();
    }
  };
  return (
    <Paper withBorder p="sm">
      <Stack gap="xs">
        <DonationFields
          value={donation}
          onChange={(next) => {
            setDonation(next);
            setTouched(true);
          }}
          disabledHint={receipt.needsReimbursement ? REIMBURSED_HINT : undefined}
        />
        {receipt.isInKind && !touched && <Text size="sm" c="dimmed">To change the donor, name them again and save.</Text>}
        <Button size="xs" w="fit-content" variant="light" disabled={!touched || (donation.isInKind && !donor)} onClick={() => void save()}>
          Save donation
        </Button>
      </Stack>
    </Paper>
  );
}
const TERMINAL = new Set(["receipt_finalized", "discarded", "rejected"]);

/**
 * /receipts/[id] — one receipt: its file, details and lines, and the actions its state allows the
 * caller. Opened from the host's finance queue at `queueBase` (`?queue=` present), a decision
 * returns to that queue. A caller who can't submit receipts is here as the person reimbursed: My
 * receipts and the reading switch refuse them, so the page links back to To confirm and skips the switch.
 */
export default function ReceiptDetailPage({ queueBase, canSubmit = true }: { queueBase?: string; canSubmit?: boolean }) {
  const { formatDateTime } = useOrgTimeFormat();
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const queueParam = useSearchParams().get("queue");
  const fromReview = queueParam !== null && queueBase !== undefined;
  const viewer = useViewer();
  const timeZone = useOrgTimeZone();
  const { isFinance, isBoard } = useRoles();
  const read = useLoad<ReceiptRead>(`/${id}`);
  const receipt = { ...read, data: read.data?.ReceiptView ?? null };
  const stuckNotice = read.data?.ReceiptOutcomeNoticeView ?? null;
  const audit = useLoad<AuditRow[]>(isFinance || isBoard ? `/${id}/audit-logs` : null);
  const ocrOff = useLoad<{ ocrEnabled: boolean }>(canSubmit ? "/settings/ocr" : null).data?.ocrEnabled === false;
  const open = receipt.data != null && !TERMINAL.has(receipt.data.state);
  const held = receipt.data?.state === "duplicate_flagged";
  const group = useLoad<DuplicateGroup>((isFinance || isBoard) && open ? `/${id}/duplicate-group` : null);
  const otherMembers = group.data?.members.filter((m) => m.id !== id) ?? [];
  const liveIds = group.data?.members.filter((m) => m.state !== "discarded").map((m) => m.id) ?? [];
  const comparing = open && liveIds.some((m) => m !== id);
  const compared = useReceipts<CompareReceipt>([...otherMembers.map((m) => m.id), ...(group.data?.dismissed ?? [])]);
  const memberKey = group.data ? group.data.members.map((m) => m.id).join(",") : null;
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set<string>());
  // A column that wasn't on the first drawing of the panel is tagged New until the page is left.
  useEffect(() => {
    if (memberKey === null) return;
    const ids = memberKey.split(",");
    if (seen.current) {
      const known = seen.current;
      const arrived = ids.filter((m) => !known.has(m));
      if (arrived.length > 0) setFresh((prior) => new Set([...prior, ...arrived]));
    }
    seen.current = new Set([...(seen.current ?? []), ...ids]);
  }, [memberKey]);
  const redrawCompare = () => {
    group.reload();
    compared.reload();
  };
  // A screen left open is usually current again before anyone clicks; the server still refuses a stale decision.
  const { reload: reloadReceipt } = receipt;
  const { reload: reloadGroup } = group;
  const { reload: reloadCompared } = compared;
  useEffect(() => {
    if (!open) return;
    const refresh = () => {
      reloadReceipt();
      reloadGroup();
      reloadCompared();
    };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [open, reloadReceipt, reloadGroup, reloadCompared]);
  useEffect(() => {
    if (group.error) showError(group.error, { title: "Couldn't load the possible copies" });
  }, [group.error]);
  const loadErrors = [...compared.errors.values()].join("; ");
  useEffect(() => {
    if (loadErrors) showError(loadErrors, { title: "Couldn't load a possible copy" });
  }, [loadErrors]);
  const [note, setNote] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const noteTooLong = reasonError(note, MAX_REASON);
  const rejectTooLong = reasonError(rejectReason, MAX_REJECT_REASON);
  // The dollar total as typed; null until then, when the field shows the one already entered.
  const [usdTotal, setUsdTotal] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [saving, setSaving] = useState(false);
  const [confirmingRead, setConfirmingRead] = useState(false);
  // A ref, not state: a second click in the same tick must see the first save already running.
  const busy = useRef(false);

  const r = receipt.data;
  const turn = useRotation(id, r?.rotation);
  if (receipt.error) return <Alert color="red">{receipt.error}</Alert>;
  if (!r) return <Text>Loading…</Text>;

  const back = fromReview
    ? { href: reviewHref(queueBase, returnQueue(queueParam, r.state)), label: "Finance review" }
    : canSubmit
      ? { href: "/receipts", label: "My receipts" }
      : { href: RECEIPT_CONFIRM_NAV.href, label: RECEIPT_CONFIRM_NAV.name };

  const reasons = r.financialReviewReasons;
  // A receipt in another currency is approved with its dollar total, unless it totals nothing.
  const takesDollars = reasons.includes("foreign_currency") && r.receiptTotalCents !== 0;
  const usdTyped = usdTotal ?? (r.usdTotalCents == null ? "" : toDollars(r.usdTotalCents));
  const usdCents = parseCents(usdTyped);
  const dateFlagged = reasons.includes("old_date") || reasons.includes("future_date");
  const taxFlagged = reasons.includes("tax");
  // Finance and the Board read the audit log, so they see whether each correction entered a value or changed one.
  const corrections = audit.data
    ? submitterCorrections(
        audit.data.filter((a) => a.action === ("field_edit" satisfies ReceiptAuditAction) && a.userId === r.uploadedByUserId),
        { taxCents: r.taxCents, receiptDate: r.receiptDate, currency: r.currency },
      )
    : [];
  const correctionOf = (field: SubmitterCorrection["field"]) => corrections.find((c) => c.field === field);
  const reasonLabel = (reason: string) =>
    reason === "submitter_correction" && corrections.length > 0
      ? corrections.map(describeCorrection).join("; ")
      : (REVIEW_REASON_LABELS[reason] ?? reason);
  const own = viewer?.id === r.uploadedByUserId;
  const reimburseeConfirms = confirmedByReimbursee(r);
  // The server refuses the person reimbursed any edit or decision on a receipt someone else uploaded, finance or not.
  const paysViewer = reimburseeConfirms && viewer?.id === r.reimburseePersonId;
  const decides = isFinance && !own && !paysViewer;
  const mayEdit = own || decides;
  const isAdult = viewer?.ageBand === "adult";
  // `movesOn` marks an action that moves the receipt out of the queue it was opened from; `runsFlow` one that runs the intake flow.
  const act = async (path: string, method: string, body: unknown, success: string, failed: string, movesOn = false, runsFlow = false): Promise<boolean> => {
    const sent = await (runsFlow ? send(`/${id}${path}`, method, body, success, failed, { runsFlow }) : send(`/${id}${path}`, method, body, success, failed));
    if (sent) {
      if (movesOn && fromReview) {
        router.push(back.href);
        return true;
      }
      setNote("");
      setRejectReason("");
      setDraft(EMPTY_DRAFT);
      audit.reload();
    }
    // A refusal reloads too: the receipt may have changed since it was shown.
    receipt.reload();
    return sent;
  };
  const actThenRedraw = async (...args: Parameters<typeof act>) => {
    const sent = await act(...args);
    redrawCompare();
    return sent;
  };
  const rejectMatch = async (otherId: string, reason: string) => {
    if (await send(`/${otherId}/reject`, "POST", { reason }, "That copy is rejected", "Couldn't reject that copy")) {
      receipt.reload();
      audit.reload();
    }
    redrawCompare();
  };
  /** Not this one: the match is a different purchase, and the panel redraws from the fresh group. */
  const notThisOne = async (otherId: string) => {
    if (await send(`/${id}/not-this-one`, "POST", { otherId }, "Dismissed as a different purchase", "Couldn't dismiss this match")) {
      receipt.reload();
      audit.reload();
    }
    redrawCompare();
  };
  const undoNotThisOne = async (otherId: string) => {
    if (await send(`/${id}/not-this-one/${encodeURIComponent(otherId)}`, "DELETE", {}, "Dismissal undone", "Couldn't undo this dismissal")) {
      receipt.reload();
      audit.reload();
    }
    redrawCompare();
  };
  const hrefOf = (other: string) => reviewDetailHref(other, returnQueue(queueParam, r.state));
  const editing = EDITABLE.has(r.state) && !r.pushedAt && mayEdit;
  const dirty = editing && isDirty(r, draft);
  // Every button that saves the draft is off while a box is over its limit.
  const tooLong = editing && draftTooLong(r, draft);
  const totalsOff = r.state === "validation_failed";
  // A saved receipt whose lines already add up still needs a way out of Totals off.
  const savedAddsUp = totalsOff && draftMath(r, EMPTY_DRAFT)?.balanced === true;
  const unread = r.state === "ocr_failed";
  const allowanceUsedUp = r.state === "ocr_queued" && audit.data?.filter((a) => isReadingAction(a.action)).at(-1)?.action === OCR_DELAYED;
  // Details saved before a failed resubmit still need a way out of Couldn't read.
  const savedTyped = unread && missingDetails(r).length === 0;
  const failed = (message: string) => showError(message, { title: "Receipt not saved" });

  const readAgain = () => act("/retry-ocr", "POST", {}, "Read again", "Couldn't read the receipt again", true);

  /** Applies the draft's writes in order; on a failure the draft keeps whatever is still unsaved. */
  const saveDraft = async (): Promise<boolean> => {
    const problem = draftProblem(r, draft);
    if (problem) {
      failed(problem);
      return false;
    }
    let remaining = draft;
    let saved = 0;
    for (const op of planSave(r, draft)) {
      try {
        await api(`/${id}${op.path}`, { method: op.method, ...(op.body ? { body: JSON.stringify(op.body) } : {}) });
      } catch (err) {
        setDraft(remaining);
        receipt.reload();
        if (saved > 0) {
          audit.reload();
          showError(`Some changes were saved. The ones still on screen were not: ${errorMessage(err)}`, { title: "Receipt only partly saved" });
        } else {
          failed(errorMessage(err));
        }
        return false;
      }
      saved++;
      if (op.addedKey !== undefined) remaining = { ...remaining, added: remaining.added.filter((a) => a.key !== op.addedKey) };
    }
    setDraft(EMPTY_DRAFT);
    receipt.reload();
    audit.reload();
    return true;
  };
  /** Runs `work` unless a save is already running, so a double click never posts a new line twice. */
  const exclusive = async (work: () => Promise<void>) => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    try {
      await work();
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  const save = () =>
    exclusive(async () => {
      if (await saveDraft()) showSuccess("Saved");
    });
  const stillOff = (message: string) => showWarning(message);
  /** Sends the saved receipt back through the flow and reports where it landed. */
  const resubmit = async (saved: boolean) => {
    let after: Receipt;
    try {
      after = await api<Receipt>(`/${id}/resubmit`, { method: "POST", body: "{}" });
    } catch (err) {
      receipt.reload();
      audit.reload();
      showError(errorMessage(err), { title: saved ? "Saved, but couldn't resubmit" : "Couldn't resubmit this receipt" });
      return;
    }
    if (after.state === "flow_error") {
      showFlowFailed(saved ? "Saved and resubmitted" : "Resubmitted");
    } else if (after.state === "validation_failed") {
      stillOff(`${saved ? "Saved. " : ""}The totals still don't add up; stays in Totals off.`);
    } else {
      showSuccess(`${saved ? "Saved and resubmitted" : "Resubmitted"}: ${receiptStateLabel(after, { viewerIsSubmitter: own })}`);
      if (fromReview) {
        router.push(back.href);
        return;
      }
    }
    receipt.reload();
    audit.reload();
  };
  /** Saves a receipt whose totals were off, and resubmits it once its lines add up to its total. */
  const saveTotalsOff = () =>
    exclusive(async () => {
      const { math, differenceCents, disagreements } = draftBalance(r, draft);
      if (dirty && !(await saveDraft())) return;
      if (math?.balanced) await resubmit(dirty);
      else if (disagreements.length > 0) stillOff(`Saved. ${disagreements.join("; ")}; stays in Totals off.`);
      else {
        const off = math && differenceCents !== null ? `${formatCents(Math.abs(differenceCents), draftCurrency(r, draft))} off` : "off";
        stillOff(`Saved. Still ${off}; stays in Totals off.`);
      }
    });
  /** Runs a state change after saving any unsaved edits, so the change acts on what the screen shows. */
  const afterSave = (run: () => Promise<unknown>) =>
    exclusive(async () => {
      if (dirty && !(await saveDraft())) return;
      await run();
    });

  return (
    <Stack>
      <Anchor component={Link} href={back.href} size="sm">← {back.label}</Anchor>
      <Group justify="space-between">
        <Title order={3}>{r.retailer ?? "Receipt"}</Title>
        <Group gap="xs">
          {r.isInKind && <Badge>Donation</Badge>}
          <Badge variant="light">{receiptStateLabel(r, { viewerIsSubmitter: own })}</Badge>
        </Group>
      </Group>
      {r.state === "rejected" ? (
        <Alert color="red" title="Rejected by finance">
          <Text size="sm">{r.validationNotes ?? "No reason was recorded."}</Text>
          {own && r.rejectionUnacknowledged && (
            <Button size="xs" mt="sm" color="red" variant="light" onClick={() => void act("/acknowledge-rejection", "POST", {}, "Acknowledged", "Couldn't acknowledge this rejection")}>
              Got it
            </Button>
          )}
        </Alert>
      ) : (
        r.validationNotes && <Alert color="yellow">{r.validationNotes}</Alert>
      )}
      {stuckNotice && <Text size="sm" c="red">Outcome email not sent: {stuckNotice.failureReason ?? "no error recorded"}</Text>}
      {READING_STATES.has(r.state) && <ReadingNotice state={r.state} reload={reloadReceipt} />}
      <PurchaseOutcomePanel receipt={r} />
      {r.financialReviewReasons.length > 0 && (
        <Alert color="blue">Finance review: {r.financialReviewReasons.map(reasonLabel).join("; ")}</Alert>
      )}
      {comparing && (
        <Badge color="orange" variant="light" w="fit-content">Possible duplicate: in a group of {liveIds.length}</Badge>
      )}
      {own && r.duplicateNotice ? (
        <Alert color="yellow">
          You already sent this receipt on{" "}
          <Anchor component={Link} href={`/receipts/${encodeURIComponent(r.duplicateNotice.matchId)}`}>{day(new Date(r.duplicateNotice.uploadedAt), timeZone)}</Anchor>.
          {" "}You can discard this copy if it is the same purchase.
        </Alert>
      ) : (
        own && held && <Alert color="yellow">Finance will check this for a possible duplicate.</Alert>
      )}
      {comparing && group.data && (
        <DuplicateCompare
          receipt={r}
          group={group.data}
          loaded={compared.loaded}
          loadErrors={compared.errors}
          onRetry={compared.reload}
          fresh={fresh}
          hrefOf={hrefOf}
          isFinance={isFinance}
          own={own}
          paysViewer={paysViewer}
          onNotThisOne={(otherId) => void notThisOne(otherId)}
          onUndo={(otherId) => void undoNotThisOne(otherId)}
          onDifferentPurchases={() => void actThenRedraw("/different-purchases", "POST", { shownIds: liveIds }, "Recorded as different purchases", "Couldn't record different purchases", true)}
          onKeepThisOne={() => actThenRedraw("/keep-this-one", "POST", { shownIds: liveIds }, "Kept; the other copies are rejected", "Couldn't keep this receipt", true)}
          onRejectMatch={(otherId, reason) => void rejectMatch(otherId, reason)}
          onRejectAsCopy={(reason) => actThenRedraw("/reject", "POST", { reason }, "Rejected", "Couldn't reject this receipt", true)}
          turn={turn}
        />
      )}
      {!comparing && r.copyOfId && r.copyOfLabel && (
        <Text size="sm">
          {REJECTED_AS_COPY}<Anchor component={Link} href={hrefOf(r.copyOfId)}>{r.copyOfLabel}</Anchor>
        </Text>
      )}

      <Group align="flex-start" grow wrap="wrap">
        <Paper withBorder p="sm" miw={280}>
          <ReceiptFile src={`${BASE}/${r.id}/file`} mimeType={r.mimeType} rotation={turn[0]} onRotate={turn[1]} />
        </Paper>
        <Stack miw={280}>
          <Text>Date: <Flagged on={dateFlagged}>{r.receiptDate ?? "—"}</Flagged>{correctionNote(correctionOf("date"))}</Text>
          <Text>
            Total: {formatCents(r.receiptTotalCents, r.currency)} (<Flagged on={taxFlagged}>tax {formatCents(r.taxCents, r.currency)}</Flagged>{correctionNote(correctionOf("tax"))}, shipping {formatCents(r.shippingCents, r.currency)}
            {r.tipCents ? `, tip ${formatCents(r.tipCents, r.currency)}` : ""}
            {r.feeCents ? `, fee ${formatCents(r.feeCents, r.currency)}` : ""}
            {r.discountCents ? `, discount ${formatCents(r.discountCents, r.currency)}` : ""})
          </Text>
          {r.usdTotalCents != null && <DollarTotal cents={r.usdTotalCents} />}
          {r.needsReimbursement && <Text>Reimbursement owed{r.reimbursementFor ? ` to ${r.reimbursementFor}` : ""}</Text>}
          {!editing && (
            <Table>
              <Table.Thead>
                <Table.Tr><Table.Th>Item</Table.Th><Table.Th>Qty</Table.Th><Table.Th>Total</Table.Th></Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {r.lineItems.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{l.description}{l.isDelayed && <Badge ml="xs" size="xs" color="orange">Backordered</Badge>}</Table.Td>
                    <Table.Td>{l.quantity}</Table.Td>
                    <Table.Td>{formatCents(l.totalPriceCents, r.currency)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}

          {editing && (
            <Group gap="xs">
              <Button size="xs" disabled={tooLong || (!dirty && !savedAddsUp && !savedTyped)} loading={saving} onClick={() => void (totalsOff ? saveTotalsOff() : unread ? afterSave(() => resubmit(dirty)) : save())}>Save changes</Button>
              {dirty && (
                <Button size="xs" variant="subtle" disabled={saving} onClick={() => setDraft(EMPTY_DRAFT)}>Undo changes</Button>
              )}
            </Group>
          )}

          <Group gap="xs">
            {own && r.state === "submitter_review" && (
              <>
                {reimburseeConfirms ? (
                  <Text size="sm" c="dimmed">The person reimbursed confirms the lines and amounts.</Text>
                ) : (
                  <Button size="xs" disabled={saving || tooLong} onClick={() => void afterSave(() => act("/submitter-confirm", "POST", { shown: shownFigures(draftedReceipt(r, draft)) }, "Confirmed", "Couldn't confirm this receipt", false, true))}>
                    {r.needsReimbursement ? CONFIRM_AS_READ : "Confirm"}
                  </Button>
                )}
                {isAdult && !r.isInKind && (
                  <Button size="xs" variant="light" disabled={saving || tooLong} onClick={() => void afterSave(() => act("/reimbursement", "PUT", { needsReimbursement: !r.needsReimbursement }, "Updated", "Couldn't change who paid"))}>
                    {r.needsReimbursement ? "I didn't pay for this" : "I paid for this myself"}
                  </Button>
                )}
              </>
            )}
            {mayEdit && r.state === "ocr_failed" && ocrOff && (
              <Text size="sm" c="dimmed">{OCR_OFF_NOTE}</Text>
            )}
            {mayEdit && r.state === "ocr_failed" && !ocrOff && (
              <Button size="xs" variant="light" disabled={saving} onClick={() => (dirty || hasTypedDetails(r) ? setConfirmingRead(true) : void readAgain())}>Read it again</Button>
            )}
            {isFinance && !paysViewer && r.state === "ocr_queued" && ocrOff && (
              <Button size="xs" variant="light" disabled={saving} onClick={() => void act("/retry-ocr", "POST", {}, "Reading this receipt", "Couldn't read this receipt")}>Read this one</Button>
            )}
            {(isFinance || isBoard) && allowanceUsedUp && <AllowanceReset personId={r.uploadedByUserId} />}
            {own && !TERMINAL.has(r.state) && (
              <ConfirmButton
                size="xs" variant="subtle" disabled={saving}
                label="Discard"
                title="Discard this receipt?"
                loss={
                  <>
                    This withdraws <strong>{r.retailer ? describeShort(r) : `the receipt uploaded on ${day(new Date(r.uploadedAt), timeZone)}`}</strong>.
                    Finance won&apos;t review it{r.needsReimbursement ? ", and its reimbursement won't be paid" : r.isInKind ? ", and the gift on it won't be recorded" : ""}.
                    A discarded receipt can&apos;t be reopened: it would have to be submitted again.
                  </>
                }
                onConfirm={() => act("/discard", "POST", {}, "Discarded", "Couldn't discard this receipt", true)}
              />
            )}
          </Group>

          {own && editing && (
            <DonationPanel
              key={String(r.isInKind)}
              receipt={r}
              onSaved={() => {
                receipt.reload();
                audit.reload();
              }}
            />
          )}

          {isFinance && (
            <Paper withBorder p="sm">
              <Stack gap="xs">
                <Text fw={500} size="sm">Finance</Text>
                {r.lastPushFailedAt && (
                  <Text size="sm" c="red">
                    Stuck since {formatDateTime(r.lastPushFailedAt)}: {r.lastError ?? "no error recorded"}
                  </Text>
                )}
                {r.state === "financial_review" && decides && (
                  <>
                    {takesDollars && (
                      <TextInput
                        label="Total in US dollars"
                        description="What the card or bank statement shows was charged"
                        required
                        inputMode="decimal"
                        leftSection="$"
                        w={280}
                        value={usdTyped}
                        onChange={(e) => setUsdTotal(e.currentTarget.value)}
                      />
                    )}
                    <Button
                      size="xs"
                      w="fit-content"
                      color="green"
                      disabled={takesDollars && !usdCents}
                      onClick={() => void act("/approve", "POST", { shown: shownFigures(r), ...(takesDollars && usdCents ? { usdTotal: usdCents / 100 } : {}) }, "Approved", "Couldn't approve this receipt", true, true)}
                    >
                      Approve
                    </Button>
                  </>
                )}
                {!TERMINAL.has(r.state) && !r.pushedAt && decides && (
                  <Group align="end" gap="xs">
                    <Textarea label="Reason to reject" error={rejectTooLong} autosize value={rejectReason} onChange={(e) => setRejectReason(e.currentTarget.value)} style={{ flex: 1 }} />
                    <Button size="xs" color="red" variant="light" disabled={saving || !rejectReason.trim() || !!rejectTooLong} onClick={() => void act("/reject", "POST", { reason: rejectReason.trim() }, "Rejected", "Couldn't reject this receipt", true)}>Reject</Button>
                  </Group>
                )}
                {r.state === "financial_review" && own && <Text size="sm" c="dimmed">Someone else in finance decides on your own receipt.</Text>}
                {r.state === "financial_review" && paysViewer && <Text size="sm" c="dimmed">Someone else in finance decides on a receipt that pays you back.</Text>}
                {held && decides && group.data && !comparing && (
                  <Group gap="xs">
                    <Text size="sm">No other receipt matches this one now.</Text>
                    <Button size="xs" w="fit-content" onClick={() => void act("/different-purchases", "POST", { shownIds: [id] }, "Released from the duplicate hold", "Couldn't release this receipt", true)}>Different purchases</Button>
                  </Group>
                )}
                {r.state === "flow_error" && !paysViewer && (
                  <Button size="xs" w="fit-content" onClick={() => void act("/restart-flow", "POST", {}, "Restarted", "Couldn't restart this receipt", true)}>Restart</Button>
                )}
                {(r.state === "discarded" || r.state === "rejected") && (
                  <Group align="end">
                    <TextInput label="Why this file is never a receipt" error={noteTooLong} value={note} onChange={(e) => setNote(e.currentTarget.value)} style={{ flex: 1 }} />
                    <Button size="xs" variant="light" color="red" disabled={!note.trim() || !!noteTooLong} onClick={() => void act("/ignore-file", "POST", { reason: note }, "This file is ignored in mail from now on", "Couldn't ignore this file")}>
                      Ignore this file from now on
                    </Button>
                  </Group>
                )}
                {r.state === "receipt_finalized" && !r.pushedAt && (
                  <Button size="xs" w="fit-content" variant="light" onClick={() => void act("/push-to-inventory", "POST", {}, "Sent", "Couldn't send this receipt downstream")}>Send downstream</Button>
                )}
              </Stack>
            </Paper>
          )}
        </Stack>
      </Group>

      {editing && <ReceiptEditor receipt={r} draft={draft} onChange={setDraft} taxNote={own} disabled={saving} />}

      <Modal opened={confirmingRead} onClose={() => setConfirmingRead(false)} title="Read it again">
        <Stack>
          <Text>A good reading keeps the details and lines saved by hand on this receipt, and fills in the rest. Unsaved changes are lost.</Text>
          <Group justify="end">
            <Button variant="default" onClick={() => setConfirmingRead(false)}>Cancel</Button>
            <Button
              onClick={() => {
                setConfirmingRead(false);
                void readAgain();
              }}
            >
              Read it again
            </Button>
          </Group>
        </Stack>
      </Modal>

      {audit.data && (
        <Paper withBorder p="sm">
          <Text fw={500} size="sm" mb="xs">History</Text>
          {audit.data.map((a) => (
            <Text key={a.id} size="xs">
              {formatDateTime(a.changedAt)} · {a.username ?? "system"} · {a.action}{a.valueAfter ? ` (${a.valueAfter})` : ""}
            </Text>
          ))}
        </Paper>
      )}
    </Stack>
  );
}
