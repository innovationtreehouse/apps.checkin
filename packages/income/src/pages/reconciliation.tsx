"use client";
import { Fragment, useState } from "react";
import { Anchor, Badge, Button, Checkbox, Code, Group, Radio, Table, Text, TextInput, Title } from "@mantine/core";
import { api, errorMessage, useIsFinance, useLoad } from "../components/api";
import { formatCents } from "@checkin/money";
import { HttpError, LoadError, showError, showSuccess, showWarning } from "@checkin/component-ui";
import { QUICKBOOKS_UNSURE } from "@checkin/quickbooks/accountTypes";
import { strayEntryOf } from "../lib/rules/reconciliation";

interface ReconRow {
  id: number;
  source: string;
  payoutGid: string;
  payoutDate: string;
  payoutNetCents: number;
  status: string;
  kind: string | null;
  reason: string | null;
  qbNote: string | null;
  /** Sent to finance alone; the registry strips it for every other role. */
  qbFaultText?: string | null;
}

const SOURCE_LABEL: Record<string, string> = { shopify: "Shopify payout", benevity: "Benevity disbursement" };

interface Deposit {
  id: string;
  txnDate: string;
  totalCents: number;
  depositToAccount: string | null;
}

interface RunResult {
  status: string;
  matched: number;
  opened: number;
  drifted: number;
}

const KIND_HELP: Record<string, string> = {
  NO_DEPOSIT: "No QuickBooks deposit matches this payout; book it, match it, or skip it with a reason",
  AMBIGUOUS_DEPOSIT: "More than one deposit could be this payout",
  TXN_SUM_MISMATCH: "The payout's transactions don't add up to its net",
  DRIFT: "The payout or its deposit changed after it was reconciled",
  POST_FAILED: "Creating the deposit failed",
  OVER_CAP: "Larger than the per-run cap, so it is never created automatically; retry to create it",
  HAND_LOADED: "A payout from loaded history, which the app never books itself; book it by hand, then match it, or skip it with a reason",
  PAYOUT_NOT_PAID: "The store no longer shows this payout as paid. If it is paid again the app takes it back; otherwise match it or skip it with a reason",
  NEEDS_MAPPING: "Held for the reason below. Books itself on the next run once items are decided on the Items page, buckets are fixed and order lines arrive. A transaction with no order, or an order whose lines never arrive, stays held: book it by hand, then match it, or skip it with a reason",
};

const LINKED_OWN_DEPOSIT = "The app had already booked this payout; it is linked to the app's own deposit and your action was not applied";
const NOT_READY = "it is being posted, its payout changed, or a books-map role it needs has no account";

/** What finance is told when a retry or a booking comes back with the payout settled, by its status. */
const SETTLED_MESSAGE: Partial<Record<string, string>> = {
  POSTED: "Booked",
  MATCHED: "Matched to a deposit already in QuickBooks",
  RESOLVED: "The payout was already settled",
};

/** Whether a note holds only stray-entry warnings, each of which may end in "; void …" advice. Such a note never says why a payout is open. */
const onlyStrayWarnings = (note: string) => note.split("; ").every((part) => strayEntryOf(part) || part.startsWith("void "));

const withNote = (message: string, note: string) => `${message}. The payout's note says: ${note}`;

/** Why a payout is still open after a retry or a booking. An over-cap payout's help says to retry, so it is left out. */
function notBookedReason({ reason, qbNote, kind }: ReconRow): string {
  if (reason) return reason;
  const help = kind && kind !== "OVER_CAP" ? KIND_HELP[kind] : undefined;
  if (help && qbNote && onlyStrayWarnings(qbNote)) return withNote(help, qbNote);
  return qbNote || help || NOT_READY;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: "POST", body: JSON.stringify(body) });
}

/**
 * One queue row's actions: on an open row, candidate deposits to match or exclude, skip, retry, book; on any row with an app note, clear it.
 * Once the app can't tell whether it booked the payout, finance may confirm they checked QuickBooks and skip anyway.
 */
function RowActions({ row, onDone }: { row: ReconRow; onDone: () => void }) {
  const candidates = useLoad<Deposit[]>(`/reconciliation/${row.id}/candidates`);
  const [basis, setBasis] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [unsure, setUnsure] = useState(false);
  const [checkedQuickBooks, setCheckedQuickBooks] = useState(false);
  const [busy, setBusy] = useState(false);

  async function act<T>(fn: () => Promise<T>, announce: string | ((answer: T) => void)) {
    setBusy(true);
    try {
      const answer = await fn();
      if (typeof announce === "string") showSuccess(announce);
      else announce(answer);
      onDone();
    } catch (err) {
      if (err instanceof HttpError && err.code === QUICKBOOKS_UNSURE) setUnsure(true);
      showError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const resolve = (body: unknown, message: string) => act(() => post(`/reconciliation/${row.id}/resolve`, body), message);
  /** Match or skip. A POSTED answer means the app linked its own deposit to the payout instead. */
  const settle = (body: unknown, message: string) =>
    act(() => post<ReconRow>(`/reconciliation/${row.id}/resolve`, body), (saved) => {
      if (saved.status === "POSTED") showWarning(saved.qbNote || LINKED_OWN_DEPOSIT);
      else showSuccess(message);
    });
  /** Retry or book. The server answers 200 with the saved row even when nothing was booked. */
  const book = (action: "retry" | "book") =>
    act(() => post<ReconRow>(`/reconciliation/${row.id}/resolve`, { action }), (saved) => {
      const settled = SETTLED_MESSAGE[saved.status];
      if (!settled) showError(`The payout was not booked: ${notBookedReason(saved)}`);
      else if (saved.qbNote) showWarning(withNote(settled, saved.qbNote));
      else showSuccess(settled);
    });
  const needReason = () => {
    if (!reason.trim()) showError("Enter a reason first");
    return !!reason.trim();
  };

  const clearNote = row.qbNote && (
    <Button size="xs" variant="default" disabled={busy} onClick={() => needReason() && resolve({ action: "clear_note", reason }, "Note cleared")}>Clear note</Button>
  );
  if (row.status !== "OPEN") {
    return (
      <Group gap="xs" align="end">
        <TextInput size="xs" label="Reason (clear the note)" value={reason} onChange={(e) => setReason(e.currentTarget.value)} w={320} />
        {clearNote}
      </Group>
    );
  }

  return (
    <>
      <Text size="sm" fw={500} mb="xs">Candidate deposits (±window, unclaimed, not excluded)</Text>
      {candidates.error ? <Text size="sm" c="red" mb="sm">{candidates.error}</Text>
        : candidates.data === null ? <Text size="sm" c="dimmed" mb="sm">Loading…</Text>
        : candidates.data.length === 0 ? <Text size="sm" c="dimmed" mb="sm">No candidates.</Text>
        : (
          <Table withTableBorder mb="sm">
            <Table.Tbody>
              {candidates.data.map((d) => (
                <Table.Tr key={d.id}>
                  <Table.Td>{d.txnDate}</Table.Td>
                  <Table.Td>{formatCents(d.totalCents)}</Table.Td>
                  <Table.Td><Code>{d.id}</Code></Table.Td>
                  <Table.Td>
                    <Group gap="xs">
                      <Button size="xs" disabled={busy} onClick={() => settle({ action: "match", depositId: d.id, ...(reason.trim() ? { reason } : {}) }, "Matched")}>Match</Button>
                      <Button
                        size="xs"
                        variant="light"
                        color="red"
                        disabled={busy}
                        onClick={() => needReason() && act(() => post("/qb-exclusions", { qbTxnId: d.id, reason }), "Deposit excluded for good")}
                      >
                        Exclude permanently
                      </Button>
                    </Group>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      <Radio.Group size="xs" label="Why skip it" value={basis} onChange={setBasis} mb="xs">
        <Group gap="md" mt={4}>
          <Radio size="xs" value="booked_by_hand" label="Booked by hand in QuickBooks" />
          <Radio size="xs" value="not_to_book" label="Shouldn't be booked" />
        </Group>
      </Radio.Group>
      {unsure && (
        <Checkbox size="xs" mb="xs" label="I checked QuickBooks; skip anyway" checked={checkedQuickBooks} onChange={(e) => setCheckedQuickBooks(e.currentTarget.checked)} />
      )}
      <Group gap="xs" align="end">
        <TextInput size="xs" label="Reason (skip, exclude, or match a deposit whose amount differs)" value={reason} onChange={(e) => setReason(e.currentTarget.value)} w={320} />
        <Button
          size="xs"
          variant="default"
          disabled={busy || !basis || !reason.trim()}
          onClick={() => settle({ action: "dismiss", basis, reason, ...(checkedQuickBooks && { checkedQuickBooks }) }, "Skipped")}
        >
          Skip
        </Button>
        {(row.kind === "POST_FAILED" || row.kind === "OVER_CAP") && (
          <Button size="xs" variant="default" disabled={busy} onClick={() => book("retry")}>Retry create</Button>
        )}
        {row.kind === "NO_DEPOSIT" && (
          <Button size="xs" variant="default" disabled={busy} onClick={() => book("book")}>Book it</Button>
        )}
        {clearNote}
      </Group>
    </>
  );
}

/** /income/reconciliation — payouts that did not match a QuickBooks deposit, with why. */
export default function ReconciliationPage() {
  const rows = useLoad<ReconRow[]>("/reconciliation");
  const count = useLoad<{ total: number }>("/reconciliation/count");
  const isFinance = useIsFinance();
  const [open, setOpen] = useState<number | null>(null);
  const [running, setRunning] = useState(false);

  const reload = () => {
    setOpen(null);
    rows.reload();
    count.reload();
  };

  async function runNow() {
    setRunning(true);
    try {
      const r = await post<RunResult>("/reconciliation/run", {});
      showSuccess(r.status === "ran" ? `Matched ${r.matched}, opened ${r.opened}, drifted ${r.drifted}` : `Nothing to run (${r.status})`);
      reload();
    } catch (err) {
      showError(errorMessage(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <>
      <Group justify="space-between" mb="md">
        <Title order={3}>Reconciliation {count.data ? <Badge ml="xs">{count.data.total}</Badge> : null}</Title>
        {isFinance && <Button size="sm" loading={running} onClick={runNow}>Run now</Button>}
      </Group>
      {rows.error && <LoadError what="the reconciliation queue" message={rows.error} onRetry={rows.reload} />}
      {rows.data === null ? <Text c="dimmed">Loading…</Text>
        : rows.data.length === 0 ? <Text c="dimmed">Nothing needs finance&apos;s attention.</Text>
        : (
          <Table striped withTableBorder>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Date</Table.Th>
                <Table.Th>Net</Table.Th>
                <Table.Th>Why</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.data.map((row) => (
                <Fragment key={row.id}>
                  <Table.Tr>
                    <Table.Td>{row.payoutDate}</Table.Td>
                    <Table.Td>{formatCents(row.payoutNetCents)}</Table.Td>
                    <Table.Td>
                      <Badge size="sm" color="orange">{row.kind ?? row.status}</Badge>{" "}
                      <Text span size="sm" c="dimmed">{row.kind ? KIND_HELP[row.kind] : ""}</Text>
                      {row.reason && <Text size="sm">{row.reason}</Text>}
                      {row.kind === "POST_FAILED" && row.qbFaultText && <Text size="sm" c="red">QuickBooks said: {row.qbFaultText}</Text>}
                      {row.qbNote && <Text size="sm" c="orange">{row.qbNote}</Text>}
                    </Table.Td>
                    <Table.Td>
                      <Text size="sm">{SOURCE_LABEL[row.source] ?? row.source}</Text>
                      <Code>{row.payoutGid}</Code>
                    </Table.Td>
                    <Table.Td>
                      {isFinance && (
                        <Anchor component="button" type="button" size="sm" onClick={() => setOpen(open === row.id ? null : row.id)}>
                          {open === row.id ? "Close" : "Resolve"}
                        </Anchor>
                      )}
                    </Table.Td>
                  </Table.Tr>
                  {open === row.id && (
                    <Table.Tr>
                      <Table.Td colSpan={5}><RowActions row={row} onDone={reload} /></Table.Td>
                    </Table.Tr>
                  )}
                </Fragment>
              ))}
            </Table.Tbody>
          </Table>
        )}
    </>
  );
}
