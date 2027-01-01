"use client";
import { useState } from "react";
import { useViewer } from "@checkin/component-ui";
import { Alert, Anchor, Badge, Button, Checkbox, Group, NumberInput, Paper, Radio, Select, Stack, Table, Text, TextInput, Title } from "@mantine/core";
import { act, api, useLoad, useWhen } from "../components/api";
import { formatGtinDisplay } from "@checkin/gtin";
import { centsToDollars, dollarsToCents, formatCents } from "@checkin/money";
import type { InKindMatchState } from "../generated/prisma/enums";
import { inKindStatesWhere } from "../lib/in-kind-match-states";
import { bodyErrors, type BodyErrors } from "../components/bodyErrors";
import {
  InKindDecisionInputSchema, InKindQbResolveInputSchema, MAX_IN_KIND_LINE_VALUE_CENTS, MAX_IN_KIND_LINES, MAX_IN_KIND_QB_REASON, MAX_IN_KIND_TOTAL_CENTS, MAX_QB_ID,
} from "../lib/in-kind-schemas";
import { freeLines } from "../lib/in-kind-value";
import { LINE_ACCOUNT_TYPES, QUICKBOOKS_UNSURE } from "@checkin/quickbooks/accountTypes";
import { ConfirmButton, HttpError, InactivePickWarning, LoadError, QuickBooksListsRefresh, showError, showSuccess, showWarning } from "@checkin/component-ui";
import { IN_KIND_STATE as STATE, type InKindSource, type WaitingOn } from "../components/inKindState";

interface QueueLine {
  id: number;
  gtin13: string | null;
  description: string | null;
  quantity: number;
  valueCents: number | null;
  suggestedValueCents: number | null;
  /** The account finance set on the line by hand; null until then. */
  quickBooksAccountId: string | null;
}

/** One account from QuickBooks' live list, as the host's books-map route returns it. */
interface LiveAccount {
  id: string;
  name: string;
  accountType: string;
  active: boolean;
}

// A donated item takes an expense account, donated equipment a fixed-asset one; the drain checks which each line needs.
const DONATED_TYPES = new Set<string>([...LINE_ACCOUNT_TYPES.donatedGoods, ...LINE_ACCOUNT_TYPES.donatedCapital]);

interface QueueItem {
  id: number;
  source: InKindSource;
  receiptId: string | null;
  receiptDate: string | null;
  donationDate: string | null;
  moneyReceivedAt: string | null;
  budgetOwnerId: number | null;
  budgetOwnerName: string | null;
  receiptTotalCents: number | null;
  totalValueCents: number | null;
  outcome: string | null;
  /** Null once the gift waits on nothing and stays only for its QuickBooks note. */
  state: WaitingOn | null;
  waitingOn: WaitingOn[];
  revenueBooking: InKindMatchState | null;
  expenseBooking: InKindMatchState | null;
  qbState: InKindMatchState | null;
  qbNote: string | null;
  warnDonorSurnameMatch: boolean;
  warnDonorIsRecorder: boolean;
  warnLargeValue: boolean;
  warnDonorReplaced: boolean;
  callerConflicted: boolean;
  allFinanceConflicted: boolean;
  lines: QueueLine[];
}

interface Bucket {
  id: number;
  name: string;
  archivedAt?: string | null;
  quickBooksClassId?: string | null;
}

const WARNINGS: { key: "warnDonorSurnameMatch" | "warnDonorIsRecorder" | "warnLargeValue" | "warnDonorReplaced"; text: string }[] = [
  { key: "warnDonorSurnameMatch", text: "The donor's surname matches someone in your household." },
  { key: "warnDonorIsRecorder", text: "The donor's surname matches the uploader's or recorder's household." },
  { key: "warnLargeValue", text: "The value is at or over the large-spend amount." },
  { key: "warnDonorReplaced", text: "The donor was replaced after the gift was recorded." },
];

const DECISION_WORDS = {
  bucketId: "Pick a bucket",
  "lineValues.valueCents": `Enter a value from $0.01 to ${formatCents(MAX_IN_KIND_LINE_VALUE_CENTS)}`,
  lineValues: `One gift takes a value on at most ${MAX_IN_KIND_LINES} lines`,
  "lineValues:custom": `The values can total at most ${formatCents(MAX_IN_KIND_TOTAL_CENTS)}`,
};

const QB_ID_WORDS = `Enter an id of at most ${MAX_QB_ID} characters`;
const QB_WORDS = {
  reason: `Enter at most ${MAX_IN_KIND_QB_REASON} characters`,
  journalEntryId: QB_ID_WORDS,
  depositId: QB_ID_WORDS,
  purchaseId: QB_ID_WORDS,
  quickBooksAccountId: "Pick another account; this one's QuickBooks id is not a number",
};

function useRoles(): { isFinance: boolean; isBoard: boolean } {
  const viewer = useViewer();
  return { isFinance: viewer?.isFinance === true, isBoard: viewer?.isBoardMember === true };
}

/** The accept screen for one gift: warnings, values for a gift without a receipt or a receipt line that comes to $0, bucket, and the three outcomes. */
function DecidePanel({ item, buckets, onDone }: { item: QueueItem; buckets: Bucket[]; onDone: () => void }) {
  const accepted = item.outcome === "ACCEPTED";
  // A gift without a receipt takes a value on every line; a receipt gift only on a line that comes to $0 on it.
  const free = item.source === "receipt" && item.receiptTotalCents !== null ? freeLines(item.lines.map((l) => l.valueCents ?? 0), item.receiptTotalCents) : [];
  const takesValue = (l: QueueLine) => !accepted && (item.source === "manual" || free[item.lines.indexOf(l)] === true);
  const [bucketId, setBucketId] = useState<string | null>(item.budgetOwnerId === null ? null : String(item.budgetOwnerId));
  const [values, setValues] = useState<Record<number, number | "">>(
    Object.fromEntries(item.lines.map((l) => [l.id, item.source === "receipt" || (l.valueCents === null && l.suggestedValueCents === null) ? "" : centsToDollars(l.valueCents ?? l.suggestedValueCents ?? 0)])),
  );
  const [attested, setAttested] = useState(false);
  const [goodsConfirmed, setGoodsConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const valued = item.lines.filter(takesValue);
  const needsValues = valued.length > 0;
  // The large-value warning's threshold, as the server reads it; until it loads, the server's flag stands.
  const settings = useLoad<{ capitalLineItemThresholdCents: number | null }>(needsValues ? "/api/expense/org-settings" : null);
  const valueCents = (lineId: number) => dollarsToCents(values[lineId] || 0);
  const allValued = valued.every((l) => valueCents(l.id) > 0);
  const liveTotalCents = valued.reduce((sum, l) => sum + valueCents(l.id), item.source === "receipt" ? (item.receiptTotalCents ?? 0) : 0);
  // An unset threshold warns on every gift, as the server does.
  const threshold = settings.data ? (settings.data.capitalLineItemThresholdCents ?? 0) : undefined;
  const warnLargeValue =
    needsValues && threshold !== undefined ? liveTotalCents >= threshold : item.warnLargeValue;
  const bucketOptions = buckets.map((b) => ({ value: String(b.id), label: b.name }));
  if (item.budgetOwnerId !== null && !buckets.some((b) => b.id === item.budgetOwnerId)) {
    bucketOptions.unshift({ value: String(item.budgetOwnerId), label: item.budgetOwnerName ?? "Current bucket" });
  }

  const bodyFor = (outcome: "accept" | "refuse" | "return") => ({
    outcome,
    confirmOutsideDonorHousehold: true,
    ...(outcome === "accept" ? { bucketId: Number(bucketId) } : {}),
    ...(outcome === "accept" && !accepted ? { confirmGoodsReceived: true } : {}),
    ...(outcome === "accept" && needsValues ? { lineValues: valued.map((l) => ({ lineId: l.id, valueCents: valueCents(l.id) })) } : {}),
  });
  const mayAccept = attested && (accepted || goodsConfirmed) && !!bucketId && (!needsValues || allValued);
  const errors: BodyErrors = (mayAccept && bodyErrors(InKindDecisionInputSchema, bodyFor("accept"), DECISION_WORDS)) || {};
  const giftError = errors.lineValues ?? errors.form;

  async function send(outcome: "accept" | "refuse" | "return") {
    const body = bodyFor(outcome);
    if (bodyErrors(InKindDecisionInputSchema, body, DECISION_WORDS)) return;
    setBusy(true);
    const label = accepted ? "Bucket changed" : outcome === "accept" ? "Gift accepted" : outcome === "refuse" ? "Gift refused" : "Gift marked returned";
    await act(() => api(`/in-kind/${item.source}/${item.id}/decision`, { method: "POST", body: JSON.stringify(body) }), label, onDone);
    setBusy(false);
  }

  const shown = WARNINGS.filter((w) => (w.key === "warnLargeValue" ? warnLargeValue : item[w.key]));
  return (
    <Paper withBorder p="md" radius="md">
      <Stack>
        {shown.length > 0 && (
          <Alert color="yellow" title="Check before deciding">
            {shown.map((w) => <Text key={w.key} size="sm">{w.text}</Text>)}
          </Alert>
        )}
        <Table>
          <Table.Thead>
            <Table.Tr><Table.Th>Item</Table.Th><Table.Th>Quantity</Table.Th><Table.Th>{needsValues ? "Value ($)" : "Value"}</Table.Th>{needsValues && <Table.Th>Suggested</Table.Th>}</Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {item.lines.map((l) => (
              <Table.Tr key={l.id}>
                <Table.Td>{l.description ?? (l.gtin13 ? formatGtinDisplay(l.gtin13) : "—")}</Table.Td>
                <Table.Td>{l.quantity}</Table.Td>
                <Table.Td>
                  {takesValue(l) ? (
                    <NumberInput aria-label={`Value of line ${l.id}`} min={0} decimalScale={2} value={values[l.id]} onChange={(v) => setValues({ ...values, [l.id]: v === "" ? "" : Number(v) || 0 })} error={errors[`lineValues.${valued.indexOf(l)}.valueCents`]} w={140} />
                  ) : (
                    formatCents(l.valueCents)
                  )}
                </Table.Td>
                {needsValues && <Table.Td>{l.suggestedValueCents === null ? "—" : formatCents(l.suggestedValueCents)}</Table.Td>}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        <Select
          label="Budget bucket"
          placeholder="Pick a bucket"
          data={bucketOptions}
          value={bucketId}
          onChange={setBucketId}
          error={errors.bucketId}
          searchable
          w={320}
        />
        <Checkbox
          label="I am not the donor and do not share a household with them."
          checked={attested}
          onChange={(e) => setAttested(e.currentTarget.checked)}
        />
        {!accepted && (
          <Checkbox
            label="To accept: I have confirmed these goods exist and arrived, not only read the receipt."
            checked={goodsConfirmed}
            onChange={(e) => setGoodsConfirmed(e.currentTarget.checked)}
          />
        )}
        {giftError && <Text size="sm" c="red" role="alert">{giftError}</Text>}
        <Group>
          <Button onClick={() => send("accept")} disabled={!mayAccept} loading={busy}>{accepted ? "Change bucket" : "Accept"}</Button>
          {!accepted && (
            <>
              <Button variant="light" color="red" onClick={() => send("refuse")} disabled={!attested} loading={busy}>Refuse</Button>
              <Button variant="light" color="gray" onClick={() => send("return")} disabled={!attested} loading={busy}>Return</Button>
            </>
          )}
        </Group>
        <Text size="xs" c="dimmed">The value is for the books only. Refused or returned goods are handled outside the app.</Text>
      </Stack>
    </Paper>
  );
}

/** The QuickBooks states the drain hands to finance to book, skip or match. */
const QB_HELD = inKindStatesWhere("heldForFinance");

const isHeld = (q: QueueItem) => q.qbState !== null && QB_HELD.includes(q.qbState);
const isDrifted = (q: QueueItem) => q.qbState === "DRIFT";

const NOT_SKIPPED = "The app had already booked this gift; it is now linked to the app's own journal entry and was not skipped";
/** True whether finance typed the id of the app's own entry or the app linked it in place of finance's pick. */
const LINKED_OWN_ENTRY = "This gift is linked to the journal entry the app itself created";

type QbAction = Record<string, string | number | boolean | null>;

/** What to fix in an action's body, once it is `ready` to send. */
const qbErrors = (ready: boolean, body: QbAction): BodyErrors => (ready && bodyErrors(InKindQbResolveInputSchema, body, QB_WORDS)) || {};

/**
 * Finance's QuickBooks actions on one gift: book it, skip it with a basis and a reason, or match entries
 * booked by hand by id, while the drain holds it for finance; and clear its note once answered.
 * Once the app can't tell whether it booked the gift, finance may confirm they checked and skip anyway.
 * A gift whose entry changed in QuickBooks can be matched again or skipped, never booked.
 * A held gift's lines can each be given an account by hand, which wins over the account rules.
 */
function QbPanel({ item, onDone }: { item: QueueItem; onDone: () => void }) {
  const [basis, setBasis] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [unsure, setUnsure] = useState(false);
  const [checkedQuickBooks, setCheckedQuickBooks] = useState(false);
  const [clearReason, setClearReason] = useState("");
  const [journalEntryId, setJournalEntryId] = useState("");
  const [depositId, setDepositId] = useState("");
  const [purchaseId, setPurchaseId] = useState("");
  const [busy, setBusy] = useState(false);
  const [lineAccount, setLineAccount] = useState<Record<number, string | null>>({});
  const live = useLoad<LiveAccount[]>(isHeld(item) ? "/api/books-map/quickbooks-accounts" : null);
  const nameOf = new Map((live.data ?? []).map((a) => [a.id, a.name]));
  const options = (live.data ?? []).filter((a) => a.active && DONATED_TYPES.has(a.accountType)).map((a) => ({ value: a.id, label: `${a.name} (${a.accountType})` }));

  const clearBody: QbAction = { action: "clear", reason: clearReason };
  const skipBody: QbAction = { action: "skip", basis, reason, ...(checkedQuickBooks && { checkedQuickBooks }) };
  const entryBody: QbAction = { action: "match", journalEntryId: journalEntryId.trim() };
  const pairBody: QbAction = { action: "match", depositId: depositId.trim(), purchaseId: purchaseId.trim() };
  const accountBody = (lineId: number): QbAction => ({ action: "set-account", lineId, quickBooksAccountId: lineAccount[lineId] ?? "" });
  const mayClear = !!clearReason.trim();
  const maySkip = !!basis && !!reason.trim();
  const mayMatchEntry = !!journalEntryId.trim();
  const mayMatchPair = !!depositId.trim() && !!purchaseId.trim();
  const pairErrors = qbErrors(mayMatchPair, pairBody);

  async function post(body: QbAction) {
    try {
      return await api<QueueItem>(`/in-kind/${item.source}/${item.id}/qb-resolve`, { method: "POST", body: JSON.stringify(body) });
    } catch (e) {
      if (e instanceof HttpError && e.code === QUICKBOOKS_UNSURE) setUnsure(true);
      throw e;
    }
  }

  async function send(body: QbAction, ok: string | ((saved: QueueItem) => void)) {
    const refused = bodyErrors(InKindQbResolveInputSchema, body, QB_WORDS);
    if (refused) {
      if (refused.form) showError(refused.form);
      return;
    }
    setBusy(true);
    await act(() => post(body), ok, onDone);
    setBusy(false);
  }

  /** Skip or match. A CREATED answer means the gift is linked to the app's own journal entry. */
  const settle = (body: QbAction, label: string, linkedOwn: string) =>
    send(body, (saved) => {
      if (saved.qbState === "CREATED") showWarning(linkedOwn, { key: `in-kind-linked-${item.source}-${item.id}` });
      else showSuccess(label);
    });

  return (
    <Paper withBorder p="md" radius="md">
      <Stack>
        {item.qbNote && (
          <Group align="end">
            <TextInput label="How it was answered" placeholder="Voided the entry in QuickBooks, …" value={clearReason} onChange={(e) => setClearReason(e.currentTarget.value)} error={qbErrors(mayClear, clearBody).reason} w={320} />
            <Button variant="light" color="gray" onClick={() => send(clearBody, "Note cleared")} disabled={!mayClear} loading={busy}>
              Clear note
            </Button>
          </Group>
        )}
        {isHeld(item) && (
          <>
            {live.error && <LoadError what="QuickBooks' account list" message={live.error} onRetry={live.reload} />}
            <QuickBooksListsRefresh />
            {item.lines.map((l) => (
              <Group key={l.id} align="end">
                <Text size="sm" w={240}>
                  {l.description ?? (l.gtin13 ? formatGtinDisplay(l.gtin13) : "Donated item")}
                  <Text span size="xs" c="dimmed" display="block">
                    {l.quickBooksAccountId ? `Set by hand: ${nameOf.get(l.quickBooksAccountId) ?? l.quickBooksAccountId}` : "From the account rules"}
                  </Text>
                </Text>
                <Select label="Account" searchable data={options} value={lineAccount[l.id] ?? null} onChange={(v) => setLineAccount({ ...lineAccount, [l.id]: v })} error={qbErrors(!!lineAccount[l.id], accountBody(l.id)).quickBooksAccountId} w={280} />
                <Button
                  variant="light"
                  onClick={() => send(accountBody(l.id), "Account set")}
                  disabled={!lineAccount[l.id]}
                  loading={busy}
                >
                  Set account
                </Button>
                {!lineAccount[l.id] && <InactivePickWarning saved={l.quickBooksAccountId} options={live.data} advice="Pick an active one." />}
              </Group>
            ))}
          </>
        )}
        {isHeld(item) && (
          <Group align="end">
            <Button onClick={() => send({ action: "book" }, "Booked in QuickBooks")} loading={busy}>Book</Button>
            <Text size="xs" c="dimmed">The app creates the journal entry, unless it finds one already booked.</Text>
          </Group>
        )}
        {(isHeld(item) || isDrifted(item)) && (
          <>
            <Radio.Group label="Why skip it" value={basis} onChange={setBasis}>
              <Group mt={4}>
                <Radio value="booked_by_hand" label="Booked by hand in QuickBooks" />
                <Radio value="not_to_book" label="Shouldn't be booked" />
              </Group>
            </Radio.Group>
            {unsure && <Checkbox label="I checked QuickBooks; skip anyway" checked={checkedQuickBooks} onChange={(e) => setCheckedQuickBooks(e.currentTarget.checked)} />}
            <Group align="end">
              <TextInput label="Reason" placeholder="Journal entry 1234, out of scope, …" value={reason} onChange={(e) => setReason(e.currentTarget.value)} error={qbErrors(maySkip, skipBody).reason} w={320} />
              <Button
                variant="light"
                color="gray"
                onClick={() => settle(skipBody, "Skipped", NOT_SKIPPED)}
                disabled={!maySkip}
                loading={busy}
              >
                Skip
              </Button>
            </Group>
            <Group align="end">
              <TextInput label="Journal entry id" value={journalEntryId} onChange={(e) => setJournalEntryId(e.currentTarget.value)} error={qbErrors(mayMatchEntry, entryBody).journalEntryId} w={160} />
              <Button variant="light" onClick={() => settle(entryBody, "Matched", LINKED_OWN_ENTRY)} disabled={!mayMatchEntry} loading={busy}>Match</Button>
            </Group>
            <Group align="end">
              <TextInput label="Deposit id" value={depositId} onChange={(e) => setDepositId(e.currentTarget.value)} error={pairErrors.depositId} w={160} />
              <TextInput label="Purchase id" value={purchaseId} onChange={(e) => setPurchaseId(e.currentTarget.value)} error={pairErrors.purchaseId} w={160} />
              <Button
                variant="light"
                onClick={() => settle(pairBody, "Matched", LINKED_OWN_ENTRY)}
                disabled={!mayMatchPair}
                loading={busy}
              >
                Match pair
              </Button>
            </Group>
          </>
        )}
      </Stack>
    </Paper>
  );
}

/** /donations/in-kind — every in-kind gift with something left to do, and finance's accept step. */
export default function InKindQueuePage() {
  const when = useWhen();
  const queue = useLoad<QueueItem[]>("/in-kind/queue");
  const owners = useLoad<Bucket[]>("/api/budget-owners");
  const { isFinance, isBoard } = useRoles();
  const [open, setOpen] = useState<string | null>(null);
  const [qbOpen, setQbOpen] = useState<string | null>(null);
  const buckets = (owners.data ?? []).filter((b) => !b.archivedAt && b.quickBooksClassId !== null);

  const mayDecide = (q: QueueItem) => !q.callerConflicted && (isFinance || (isBoard && q.allFinanceConflicted));
  const decidable = (q: QueueItem) => q.state === "decision" || (q.outcome === "ACCEPTED" && q.revenueBooking === null && q.expenseBooking === null && (q.state === "bucket" || q.state === "capital" || q.state === "register" || q.state === "booking"));

  return (
    <>
      <Title order={3} mb="md">In-kind queue</Title>
      <Text size="sm" c="dimmed" mb="md">
        Every gift of goods is accepted, refused or returned by a finance holder outside the household of whoever uploaded or recorded it;
        a Board member decides when every finance holder is conflicted.
      </Text>
      {queue.error && <LoadError what="the in-kind queue" message={queue.error} onRetry={queue.reload} />}
      {queue.data?.length === 0 && <Text c="dimmed">Nothing in the queue.</Text>}
      {!!queue.data?.length && (
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Status</Table.Th><Table.Th>Source</Table.Th><Table.Th>Date</Table.Th>
              <Table.Th>Value</Table.Th><Table.Th>Bucket</Table.Th><Table.Th>Bookings</Table.Th><Table.Th />
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {queue.data.map((q) => {
              const key = `${q.source}:${q.id}`;
              return [
                <Table.Tr key={key}>
                  <Table.Td>
                    {isDrifted(q) && q.state === "booking" ? <Badge color="red">Changed in QuickBooks</Badge> : q.state ? <Badge color={STATE[q.state].color}>{STATE[q.state].label}</Badge> : <Badge color="yellow">QuickBooks note</Badge>}
                  </Table.Td>
                  <Table.Td><Anchor href={`/donations/in-kind/${q.source}/${q.id}`}>{q.source === "receipt" ? `Receipt ${q.receiptId}` : "No receipt"}</Anchor></Table.Td>
                  <Table.Td>{q.receiptDate ?? q.donationDate ?? when(q.moneyReceivedAt)}</Table.Td>
                  <Table.Td>{q.totalValueCents === null ? "—" : formatCents(q.totalValueCents)}</Table.Td>
                  <Table.Td>{q.budgetOwnerName ?? "—"}</Table.Td>
                  <Table.Td>
                    {q.revenueBooking || q.expenseBooking ? `Revenue ${q.revenueBooking ?? "—"}, expense ${q.expenseBooking ?? "—"}` : q.qbState ?? "—"}
                    {q.qbNote && <Text size="xs" c="dimmed" style={{ whiteSpace: "pre-line" }}>{q.qbNote}</Text>}
                  </Table.Td>
                  <Table.Td>
                    {decidable(q) && mayDecide(q) && (
                      <Button size="xs" variant="light" onClick={() => setOpen(open === key ? null : key)}>{q.outcome ? "Change bucket" : "Decide"}</Button>
                    )}
                    {decidable(q) && q.callerConflicted && <Text size="xs" c="dimmed">You are conflicted on this gift</Text>}
                    {q.state === "replay" && isFinance && (
                      <ConfirmButton
                        size="xs" variant="light"
                        label="Keep first values"
                        title="Keep the first values?"
                        loss={
                          <>
                            Receipt <strong>{q.receiptId}</strong> was resent with different values. This keeps the gift on the
                            first ones, a receipt total of <strong>{formatCents(q.receiptTotalCents)}</strong>, and clears the
                            warning. The gift can&apos;t be switched to the resent values afterwards.
                          </>
                        }
                        onConfirm={() => act(() => api(`/in-kind/receipt/${q.id}/settle`, { method: "POST", body: JSON.stringify({ kind: "replay" }) }), "Settled", queue.reload)}
                      />
                    )}
                    {isFinance && (isHeld(q) || isDrifted(q) || q.qbNote) && (
                      <Button size="xs" variant="light" onClick={() => setQbOpen(qbOpen === key ? null : key)}>QuickBooks</Button>
                    )}
                  </Table.Td>
                </Table.Tr>,
                open === key && (
                  <Table.Tr key={`${key}:panel`}>
                    <Table.Td colSpan={7}>
                      <DecidePanel item={q} buckets={buckets} onDone={() => { setOpen(null); queue.reload(); }} />
                    </Table.Td>
                  </Table.Tr>
                ),
                qbOpen === key && (
                  <Table.Tr key={`${key}:qb`}>
                    <Table.Td colSpan={7}>
                      <QbPanel item={q} onDone={() => { setQbOpen(null); queue.reload(); }} />
                    </Table.Td>
                  </Table.Tr>
                ),
              ];
            })}
          </Table.Tbody>
        </Table>
      )}
    </>
  );
}
