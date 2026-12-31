"use client";
import { Fragment, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { Alert, Anchor, Badge, Button, Group, NumberInput, Paper, Radio, ScrollArea, Select, SimpleGrid, Stack, Table, Text, TextInput, Textarea, Title } from "@mantine/core";
import { formatGtinDisplay } from "@checkin/gtin";
import {
  CATALOG_SEARCH_DEBOUNCE_MS, CatalogNamesUnavailable, HttpError, MIN_CATALOG_SEARCH_LENGTH, NO_CATALOG_NAMES, catalogItemLabel, catalogSearchTerm, useCatalogSearch, withLookup, withProvisionalNames, provisionalLabel, type ProvisionalName,
  clearError, invalidateLoads, showError, showSuccess, showWarning, type CatalogItem, type CatalogNames,
  useOrgTimeFormat,
} from "@checkin/component-ui";
import { USAGE_BEHAVIORS, convertedQuantity } from "@checkin/receipt-types";
import { LINE_STATUS_COLOR, LINE_STATUS_LABEL, api, stateColor, stateLabel, errorMessage, useCanCloseOut, useCanManage, useLoad } from "../components/api";
import { type CurrencyCode, formatCents } from "@checkin/money";
import { type LineFormFields, type LineFormKind, MAX_STOCK_COUNT, lineFormBody, lineFormErrors, lineFormStart, lineFormUnchanged, suggestedStockCount } from "../lib/line-form";
import { fieldErrors } from "../lib/field-errors";
import { needsStockCount } from "../lib/stock-count";
import { lineLockReason } from "../lib/line-lock";
import { vendorKeyOf } from "../lib/vendor-key";
import { MATCHING_PENDING_REASON, type RecognitionStatus } from "../db/schema";
import { CLOSE_OUT_DISPOSITIONS, CloseOutBodySchema, DISPOSITION_LABEL, LEG_LABEL, receiptLegs, type ApplyLeg, type CloseOutBody, type CloseOutDisposition } from "../lib/legs";

interface Receipt {
  id: number;
  state: string;
  validationNotes?: string | null;
  createdAt: string;
  inventoryAppliedAt: string | null;
  inventoryUnconfirmedAt: string | null;
  expenseAppliedAt: string | null;
  donationAppliedAt: string | null;
  matchingPendingSince?: string | null;
  matchingPendingReason?: string | null;
  applyFirstFailedAt?: string | null;
}
const PENDING_REASON_TEXT: Readonly<Record<string, string>> = MATCHING_PENDING_REASON;

/** Why matching couldn't run; a pending receipt with no recorded reason waited on a catalog outage. */
function matchingPendingReason(receipt: Receipt): string {
  return PENDING_REASON_TEXT[receipt.matchingPendingReason ?? "catalog_unavailable"] ?? MATCHING_PENDING_REASON.unexpected_error;
}

interface LineItem {
  receiptLineItemId: number;
  lineNumber: number;
  description: string;
  partNumber: string | null;
  manufacturer: string | null;
  quantity: number;
  unitPriceCents?: number;
  totalPriceCents?: number;
}
interface ParsedReceipt {
  receiptId?: string;
  openBackorders: number;
  vendorName?: string | null;
  /** The server reads the stored receipt through CompletedReceiptSchema, which checks it. */
  currency: CurrencyCode;
  receiptTotalCents?: number;
  taxCents?: number;
  shippingCents?: number;
  discountCents?: number;
  receiptDate: string | null;
  isInKind?: boolean;
  lineItems: LineItem[];
}
interface LineStatus {
  id: number;
  receiptLineItemId: number;
  recognitionStatus: RecognitionStatus;
  assignedGtin13: string | null;
  provisionalItemGtin13: string | null;
  proposedName: string | null;
  conversionFactor: number;
  stockCount: number | null;
}
interface Detail {
  ReceivedReceipt: Receipt;
  WorkflowReceiptView: ParsedReceipt;
  ReceivedReceiptLineStatus: LineStatus[];
}

/** GET /api/catalog/categories and /subcategories rows; both lists omit archived entries. */
interface CategoryOption {
  id: number;
  name: string;
  letter: string;
}
interface SubcategoryOption {
  id: number;
  name: string;
  number: number;
  categoryId: number;
}
/** The provisional names GET /api/inventory/org-items/{gtin13} returns beside the row. */
interface OrgItemNames { InventoryProvisionalItem?: ProvisionalName[] }

/** A line's conversion as the page writes it: "2.5 × 3 = 7.5". */
function conversionMath(quantity: number, conversionFactor: number): string {
  return `${quantity} × ${conversionFactor} = ${convertedQuantity(quantity, conversionFactor)}`;
}

/** A part's catalog name, else its provisional name from org-items, else the error the catalog or org-items read threw. */
async function partName(gtin13: string): Promise<unknown> {
  const catalog = await api<CatalogItem>(`/api/catalog/items/${gtin13}`).then((item): unknown => item.name, (e: unknown) => e);
  if (typeof catalog === "string") return catalog;
  let row: OrgItemNames | null = null;
  try {
    row = await api<OrgItemNames>(`/api/inventory/org-items/${gtin13}`);
  } catch (e) {
    // A 404 means the org has no row for the part; any other failure leaves the name unknown.
    if (!(e instanceof HttpError && e.status === 404)) return e;
  }
  const provisional = row?.InventoryProvisionalItem?.find((p) => p.provisionalGtin13 === gtin13);
  return provisional ? provisionalLabel(provisional) : catalog;
}

/** Part names by GTIN, one lookup per distinct GTIN, with the GTINs the catalog lacks or failed to answer for. */
function usePartNames(gtins: string[]): CatalogNames {
  const [lookup, setLookup] = useState<CatalogNames>(NO_CATALOG_NAMES);
  const key = [...new Set(gtins)].sort().join(",");
  useEffect(() => {
    if (!key) return;
    let live = true;
    const ids = key.split(",");
    Promise.all(ids.map(partName))
      .then((found) => { if (live) setLookup(ids.reduce((acc, gtin13, i) => withLookup(acc, gtin13, found[i]), NO_CATALOG_NAMES)); });
    return () => { live = false; };
  }, [key]);
  return lookup;
}

/**
 * /inventory/receiving/[id] — one receipt's lines, their mapping decisions, and the push controls.
 * `backHref` is the page it was opened from, which the back link returns to.
 */
/** The receipts listing this vendor changes: this one, and the other waiting receipts from the same vendor once known. */
function sameVendorText(vendorName: string, receiptId: number, waiting: { id: number; vendorName?: string | null }[] | null): string {
  if (!waiting) return "this receipt and any other receipt from this vendor waiting here";
  const key = vendorKeyOf(vendorName);
  const others = waiting.filter((r) => r.id !== receiptId && r.vendorName && vendorKeyOf(r.vendorName) === key).length;
  if (others === 0) return "this receipt";
  return `this receipt and ${others} other waiting ${others === 1 ? "receipt" : "receipts"} from this vendor`;
}

export default function ReceiptPage({ backHref = "/inventory/receiving" }: { backHref?: string }) {
  const { formatDateTime } = useOrgTimeFormat();
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const canManage = useCanManage();
  const canCloseOut = useCanCloseOut();
  const detail = useLoad<Detail>(`/receipts/${id}`);
  const partLookup = usePartNames((detail.data?.ReceivedReceiptLineStatus ?? []).flatMap((ls) => ls.assignedGtin13 ?? ls.provisionalItemGtin13 ?? []));
  const [busy, setBusy] = useState(false);
  const [openLineId, setOpenLineId] = useState<number | null>(null);
  const [confirmVendor, setConfirmVendor] = useState(false);
  const waiting = useLoad<{ id: number; vendorName?: string | null }[]>(confirmVendor ? "/receipts?state=pending_review" : null);

  /** Returns to the page the receipt was opened from once the receipt is resolved. */
  function leaveIfResolved(state: string): boolean {
    if (state !== "resolved") return false;
    showSuccess("Receipt resolved");
    router.push(backHref);
    return true;
  }

  /** Posts an action. A line decision (`lineDecision`) can complete and apply the receipt, so it re-reads the state after. */
  async function act(path: string, body?: unknown, message = "Saved", lineDecision = false): Promise<boolean> {
    setBusy(true);
    try {
      const res = await api<{ state?: string; validationNotes?: string } | null>(path, {
        method: "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (res?.validationNotes) {
        const title = res.state === "applying" ? "Apply didn't finish" : "Apply failed";
        showError(res.validationNotes, { title });
        return true;
      }
      // An unreadable state leaves the page as it is; the reload below reports the failure.
      const after = lineDecision ? await api<Detail>(`/receipts/${id}`).catch(() => null) : null;
      if (!(after && leaveIfResolved(after.ReceivedReceipt.state))) showSuccess(message);
      return true;
    } catch (err) {
      showError(errorMessage(err), { title: "Couldn't save" });
      return false;
    } finally {
      setBusy(false);
      // After a failure too: a refused step can still have moved the receipt.
      invalidateLoads();
    }
  }

  if (detail.error) return <Alert color="red" title="Couldn't load the receipt">{detail.error}</Alert>;
  if (!detail.data) return <Text c="dimmed">Loading…</Text>;
  const { ReceivedReceipt: receipt, WorkflowReceiptView: parsed, ReceivedReceiptLineStatus: lines } = detail.data;
  const lockReason = lineLockReason(receipt);
  const editable = canManage && !lockReason;
  // Waits for a person: a failed apply, or one left applying with a recorded failure.
  const stuck = receipt.state === "apply_failed" || (receipt.state === "applying" && !!receipt.applyFirstFailedAt);
  const base = `/receipts/${receipt.id}`;
  const items = new Map(parsed.lineItems.map((li) => [li.receiptLineItemId, li]));
  const partLabels = withProvisionalNames(partLookup);
  const legs = receiptLegs(receipt, parsed.isInKind ?? false, lines);

  /** Runs matching now, then says how many of the lines undecided before it matched. */
  async function runMatching() {
    const undecided = new Set(lines.filter((ls) => ls.recognitionStatus === "unrecognized").map((ls) => ls.id));
    setBusy(true);
    try {
      await api(`${base}/run-matching`, { method: "POST" });
      const after = await api<Detail>(base);
      if (leaveIfResolved(after.ReceivedReceipt.state)) return;
      if (after.ReceivedReceipt.matchingPendingSince) {
        showWarning(`Matching still couldn't run because ${matchingPendingReason(after.ReceivedReceipt)}. Try again later, or map the lines by hand.`, { autoClose: 4000 });
      } else {
        const matched = after.ReceivedReceiptLineStatus.filter((ls) => undecided.has(ls.id) && ls.recognitionStatus === "recognized").length;
        showSuccess(`${matched} ${matched === 1 ? "line" : "lines"} matched`);
      }
    } catch (err) {
      showError(errorMessage(err), { title: "Couldn't run matching" });
    } finally {
      setBusy(false);
      // After a failure too: a refused step can still have moved the receipt.
      invalidateLoads();
    }
  }

  return (
    <>
      {editable && openLineId !== null ? (
        <Anchor component="button" size="sm" onClick={() => setOpenLineId(null)}>← Back to receipt</Anchor>
      ) : (
        <Anchor component={Link} href={backHref} size="sm">← Back</Anchor>
      )}
      <Group justify="space-between" mt="md">
        <Stack gap={0}>
          <Title order={3}>{parsed.vendorName ?? "Receipt"} · {formatCents(parsed.receiptTotalCents, parsed.currency)}</Title>
          <Text size="sm" c="dimmed">{parsed.receiptDate ?? "No date"}</Text>
        </Stack>
        <Group gap="xs">
          {receipt.matchingPendingSince && <Badge size="lg" variant="light" color="yellow">Matching pending</Badge>}
          {receipt.matchingPendingSince && canManage && (
            <Button size="xs" variant="light" loading={busy} onClick={runMatching}>Run matching now</Button>
          )}
          <Badge size="lg" variant="light" color={stateColor(receipt.state, parsed.openBackorders)}>{stateLabel(receipt.state, parsed.openBackorders)}</Badge>
        </Group>
      </Group>
      <Group gap="xl" align="start" my="md">
        <Field label="Total" value={formatCents(parsed.receiptTotalCents, parsed.currency)} money />
        <Field label="Tax" value={formatCents(parsed.taxCents, parsed.currency)} money />
        <Field label="Shipping" value={formatCents(parsed.shippingCents, parsed.currency)} money />
        <Field label="Discount" value={formatCents(parsed.discountCents ? -parsed.discountCents : parsed.discountCents, parsed.currency)} money />
        <Field label="Receipt id" value={parsed.receiptId ?? "—"} mono />
        <Field label="Received" value={formatDateTime(receipt.createdAt)} />
      </Group>
      {receipt.matchingPendingSince && (
        <Text size="sm" c="dimmed" mb="md">{`Matching didn't run because ${matchingPendingReason(receipt)}. Run matching now, or map the lines by hand.`}</Text>
      )}
      {receipt.validationNotes && <Alert color="orange" mb="md" title="Last push failed">{receipt.validationNotes}</Alert>}
      {receipt.state === "applying" && !stuck && (
        <Text size="sm" c="dimmed" mb="md">Applying — the system retries this automatically.</Text>
      )}
      {canManage && stuck && (
        <Alert color="gray" mb="md" title="Lines locked">
          Lines are locked once a receipt is sent to apply. Retry sends the part that failed with the same lines.
        </Alert>
      )}
      {canManage && (
        <Group mb="md">
          {receipt.state === "pending_review" && (
            <Button
              loading={busy}
              onClick={async () => {
                if (await act(`${base}/proceed`, undefined, "Proceeded")) await act(`${base}/apply`, undefined, "Applied");
              }}
            >
              Proceed
            </Button>
          )}
          {receipt.state === "pending_review" && parsed.vendorName && (
            <Button variant="subtle" color="gray" disabled={busy || confirmVendor} onClick={() => setConfirmVendor(true)}>
              This vendor is non-inventory
            </Button>
          )}
          {stuck && (
            <Button
              variant="light"
              loading={busy}
              onClick={async () => {
                if (await act(`${base}/retry-apply`, undefined, "Retrying")) await act(`${base}/apply`, undefined, "Applied");
              }}
            >
              Retry apply
            </Button>
          )}
        </Group>
      )}
      {canManage && confirmVendor && parsed.vendorName && (
        <Alert color="gray" mb="md" title={`Treat every receipt from ${parsed.vendorName} as non-inventory?`}>
          <Text size="sm" mb="sm">
            {`Every line on ${sameVendorText(parsed.vendorName, receipt.id, waiting.data)} is marked non-inventory, replacing any part match already made on it. `}
            Later receipts from this vendor skip part mapping and go straight to finance. You can remove the vendor from the
            list on the Part mapping page. Don&apos;t list a store that also sells parts you stock.
          </Text>
          <Group>
            <Button
              size="xs"
              loading={busy}
              onClick={async () => {
                if (await act(`${base}/non-inventory-vendor`, undefined, `${parsed.vendorName} listed as non-inventory`, true)) setConfirmVendor(false);
              }}
            >
              List vendor
            </Button>
            <Button size="xs" variant="subtle" onClick={() => setConfirmVendor(false)}>Cancel</Button>
          </Group>
        </Alert>
      )}
      {canCloseOut && receipt.state === "apply_failed" && (
        <CloseOutForm
          unapplied={legs.filter((l) => !l.applied).map((l) => l.leg)}
          busy={busy}
          onSubmit={(body) => act(`${base}/close-out`, body, "Closed by hand")}
        />
      )}
      {receipt.state === "closed_by_hand" && <ClosedOutSummary receiptId={receipt.id} legs={legs} />}
      <CatalogNamesUnavailable lookup={partLookup} />
      <Table withTableBorder>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>#</Table.Th>
            <Table.Th>Description</Table.Th>
            <Table.Th>Part</Table.Th>
            <Table.Th>Qty</Table.Th>
            <Table.Th ta="right">Unit</Table.Th>
            <Table.Th ta="right">Total</Table.Th>
            <Table.Th>Mapping</Table.Th>
            {editable && <Table.Th>Actions</Table.Th>}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {lines.map((ls, i) => {
            const li = items.get(ls.receiptLineItemId);
            const lineBase = `${base}/lines/${ls.id}`;
            const isOpen = editable && openLineId === ls.id;
            const mappedGtin = ls.assignedGtin13 ?? ls.provisionalItemGtin13;
            const uncounted = needsStockCount(ls, li?.quantity);
            // A provisional part has no row until the receipt applies, and then takes the proposed name, else the line's description.
            const mappedName = (mappedGtin && partLookup.names.get(mappedGtin)) ?? (ls.assignedGtin13 ? undefined : ls.proposedName ?? li?.description) ?? (mappedGtin && partLabels.get(mappedGtin));
            return (
              <Fragment key={ls.id}>
                <Table.Tr bg={isOpen ? "var(--mantine-color-blue-light)" : undefined}>
                  <Table.Td>{li?.lineNumber ?? i + 1}</Table.Td>
                  <Table.Td>{li?.description ?? "—"}</Table.Td>
                  <Table.Td>{[li?.manufacturer, li?.partNumber].filter(Boolean).join(" ") || "—"}</Table.Td>
                  <Table.Td>{li?.quantity ?? "—"}</Table.Td>
                  <Table.Td ta="right" ff="monospace" style={{ whiteSpace: "nowrap" }}>{formatCents(li?.unitPriceCents, parsed.currency)}</Table.Td>
                  <Table.Td ta="right" ff="monospace" style={{ whiteSpace: "nowrap" }}>{formatCents(li?.totalPriceCents, parsed.currency)}</Table.Td>
                  <Table.Td>
                    <Badge size="sm" variant="light" color={LINE_STATUS_COLOR[ls.recognitionStatus]}>
                      {LINE_STATUS_LABEL[ls.recognitionStatus]}
                    </Badge>
                    {mappedGtin && (
                      <Text size="xs" ff="monospace" c="dimmed">
                        {formatGtinDisplay(mappedGtin)}{mappedName ? ` · ${mappedName}` : ""} ×{ls.conversionFactor}
                      </Text>
                    )}
                    {uncounted && !lockReason && <Badge size="sm" variant="light" color="orange">Needs a stock count</Badge>}
                    {li && mappedGtin && (uncounted || ls.stockCount != null) && (
                      <Text size="xs" c="dimmed">
                        {conversionMath(li.quantity, ls.conversionFactor)}{ls.stockCount != null ? ` · counted as ${ls.stockCount}` : ""}
                      </Text>
                    )}
                  </Table.Td>
                  {editable && (
                    <Table.Td>
                      {isOpen ? (
                        <Button size="xs" variant="subtle" onClick={() => setOpenLineId(null)}>Close</Button>
                      ) : ls.recognitionStatus !== "unrecognized" ? (
                        <Button size="xs" variant="subtle" color="gray" onClick={() => setOpenLineId(ls.id)}>{uncounted ? "Set count" : "Change"}</Button>
                      ) : (
                        <Group gap={4} wrap="nowrap">
                          <Button size="xs" variant="light" onClick={() => setOpenLineId(ls.id)}>Associate</Button>
                          <Button size="xs" variant="subtle" loading={busy} onClick={() => act(`${lineBase}/non-inventory`, undefined, "Marked not inventory", true)}>
                            Not inventory
                          </Button>
                        </Group>
                      )}
                    </Table.Td>
                  )}
                </Table.Tr>
                {isOpen && (
                  <Table.Tr>
                    <Table.Td colSpan={COLUMNS + 1}>
                      <Paper component="section" p="md" withBorder aria-label={`Line ${li?.lineNumber ?? i + 1} details`}>
                        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
                          <LineDetails item={li} currency={parsed.currency} />
                          <LineForm
                            start={lineFormStart(ls)}
                            quantity={li?.quantity ?? 1}
                            busy={busy}
                            onCancel={() => setOpenLineId(null)}
                            onNonInventory={ls.recognitionStatus === "non_inventory" ? undefined : async () => {
                              if (await act(`${lineBase}/non-inventory`, undefined, "Marked not inventory")) setOpenLineId(null);
                            }}
                            onSubmit={async (form, body) => {
                              if (await act(`${lineBase}/${form}`, body, "Saved", true)) setOpenLineId(null);
                            }}
                          />
                        </SimpleGrid>
                      </Paper>
                    </Table.Td>
                  </Table.Tr>
                )}
              </Fragment>
            );
          })}
        </Table.Tbody>
      </Table>
    </>
  );
}

const CLOSE_OUT_WORDS: Record<keyof CloseOutBody, string> = { note: "Enter a note", legs: "Choose an outcome for each part" };

/**
 * Closes an apply_failed receipt as handled by hand: a disposition for each part that never applied,
 * and a note. Sends only once every part has one and the note is not blank.
 */
function CloseOutForm({ unapplied, busy, onSubmit }: {
  unapplied: ApplyLeg[];
  busy: boolean;
  onSubmit: (body: { note: string; legs: Partial<Record<ApplyLeg, CloseOutDisposition>> }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [chosen, setChosen] = useState<Partial<Record<ApplyLeg, CloseOutDisposition>>>({});
  const ready = note.trim() !== "" && unapplied.every((leg) => chosen[leg]);
  const body = { note: note.trim(), legs: chosen };
  const refused = ready ? fieldErrors(CloseOutBodySchema, body, CLOSE_OUT_WORDS) : null;
  if (!open) {
    return (
      <Group mb="md">
        <Button variant="light" color="gray" onClick={() => setOpen(true)}>Close out</Button>
      </Group>
    );
  }
  return (
    <Paper component="section" aria-label="Close out" p="md" mb="md" withBorder>
      <Stack gap="sm">
        <Title order={5}>Close out as handled by hand</Title>
        <Text size="sm" c="dimmed">{"A closed receipt is never applied again and can't be reopened."}</Text>
        {unapplied.map((leg) => (
          <Radio.Group
            key={leg}
            label={`${LEG_LABEL[leg]} (not applied)`}
            value={chosen[leg] ?? null}
            onChange={(v) => {
              const disposition = CLOSE_OUT_DISPOSITIONS.find((d) => d === v);
              if (disposition) setChosen((c) => ({ ...c, [leg]: disposition }));
            }}
          >
            <Group gap="md" mt={4}>
              {CLOSE_OUT_DISPOSITIONS.map((d) => <Radio key={d} size="xs" value={d} label={DISPOSITION_LABEL[d]} />)}
            </Group>
          </Radio.Group>
        ))}
        {refused?.legs && <Text size="xs" c="red">{refused.legs}</Text>}
        <Textarea label="Note" required value={note} onChange={(e) => setNote(e.currentTarget.value)} error={refused?.note} autosize minRows={2} />
        <Group gap="xs">
          <Button loading={busy} disabled={!ready} onClick={() => { if (!refused) onSubmit(body); }}>Close out</Button>
          <Button variant="subtle" onClick={() => setOpen(false)}>Cancel</Button>
        </Group>
      </Stack>
    </Paper>
  );
}

interface CloseOutRow {
  eventType: string;
  actorUsername: string | null;
  createdAt: string;
  details: unknown;
}

/** The close-out's note and outcome per part, as its audit row records them. */
function closeOutRecord(details: unknown): { note: string; legs: Record<string, string> } | null {
  if (typeof details !== "object" || details === null || !("note" in details) || !("legs" in details)) return null;
  const { note, legs } = details;
  if (typeof note !== "string" || typeof legs !== "object" || legs === null) return null;
  return { note, legs: Object.fromEntries(Object.entries(legs).filter((e): e is [string, string] => typeof e[1] === "string")) };
}

const LEG_OUTCOME: Readonly<Record<string, string>> = { applied: "Applied", ...DISPOSITION_LABEL };

/** Which parts applied and how the rest were settled, with who closed the receipt and their note. */
function ClosedOutSummary({ receiptId, legs }: { receiptId: number; legs: { leg: ApplyLeg; applied: boolean }[] }) {
  const { formatDateTime } = useOrgTimeFormat();
  const log = useLoad<CloseOutRow[]>(`/audit-log?receiptId=${receiptId}`);
  const row = log.data?.find((r) => r.eventType === "receipt_closed_by_hand");
  const record = row ? closeOutRecord(row.details) : null;
  return (
    <Alert color="gray" mb="md" title="Closed by hand">
      <Stack gap={4}>
        {legs.map(({ leg, applied }) => (
          <Text key={leg} size="sm">
            {LEG_LABEL[leg]}: {applied ? "Applied" : LEG_OUTCOME[record?.legs[leg] ?? ""] ?? "Not applied"}
          </Text>
        ))}
        {record && <Text size="sm">Note: {record.note}</Text>}
        {row && <Text size="xs" c="dimmed">{row.actorUsername ?? "Someone"} closed it on {formatDateTime(row.createdAt)}</Text>}
        {log.error && <Text size="xs" c="red">{`Couldn't load the close-out record: ${log.error}`}</Text>}
      </Stack>
    </Alert>
  );
}

/** Columns before Actions; the open line's detail row spans them all. */
const COLUMNS = 7;

function Field({ label, value, money, mono }: { label: string; value: string; money?: boolean; mono?: boolean }) {
  return (
    <Stack gap={2}>
      <Text size="xs" c="dimmed">{label}</Text>
      <Text size="sm" ff={money || mono ? "monospace" : undefined}>{value}</Text>
    </Stack>
  );
}

/** The open line as the receipt states it, shown beside its mapping form. */
function LineDetails({ item, currency }: { item: LineItem | undefined; currency: CurrencyCode }) {
  if (!item) return <Text c="dimmed">This line is missing from the stored receipt.</Text>;
  return (
    <Stack gap="xs">
      <Title order={5}>Line {item.lineNumber}: {item.description}</Title>
      <SimpleGrid cols={3} spacing="sm">
        <Field label="Part #" value={item.partNumber ?? "—"} mono />
        <Field label="Manufacturer" value={item.manufacturer ?? "—"} />
        <Field label="Qty" value={String(item.quantity)} />
        <Field label="Unit price" value={formatCents(item.unitPriceCents, currency)} money />
        <Field label="Line total" value={formatCents(item.totalPriceCents, currency)} money />
      </SimpleGrid>
    </Stack>
  );
}

/** GET /api/workflow-mapping/provisional-parts rows: the org's pending and local-only parts. */
interface ProvisionalPart { gtin13: string; name: string; status: string }

const PROVISIONAL_PARTS_ERROR_KEY = "workflow-provisional-parts";

const provisionalPartLabel = (part: ProvisionalPart) =>
  `${provisionalLabel({ provisionalGtin13: part.gtin13, name: part.name, status: part.status })} · ${formatGtinDisplay(part.gtin13)}`;

/** The org's pending and local-only parts matching the typed text, for the current text only; a failed search raises a standing red chip. */
function useProvisionalParts(q: string): ProvisionalPart[] {
  const [result, setResult] = useState<{ term: string; parts: ProvisionalPart[] } | null>(null);
  const term = catalogSearchTerm(q);
  useEffect(() => {
    if (term === null) return;
    let live = true;
    const timer = setTimeout(() => {
      api<ProvisionalPart[]>(`/provisional-parts?q=${encodeURIComponent(term)}`)
        .then((parts) => {
          if (!live) return;
          clearError(PROVISIONAL_PARTS_ERROR_KEY);
          setResult({ term, parts });
        })
        .catch((e: unknown) => {
          if (!live) return;
          showError(`Couldn't load your local and pending parts: ${errorMessage(e)}`, { key: PROVISIONAL_PARTS_ERROR_KEY, title: "Search failed" });
          setResult({ term, parts: [] });
        });
    }, CATALOG_SEARCH_DEBOUNCE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [term]);
  return result && result.term === term ? result.parts : [];
}

function LineForm({ start, quantity, busy, onSubmit, onCancel, onNonInventory }: {
  start: LineFormFields;
  quantity: number;
  busy: boolean;
  onSubmit: (form: LineFormKind, body: NonNullable<ReturnType<typeof lineFormBody>>) => void;
  onCancel: () => void;
  onNonInventory?: () => void;
}) {
  const [form, setForm] = useState<LineFormKind>("associate");
  const [chosen, setChosen] = useState<CatalogItem | null>(null);
  const [chosenPart, setChosenPart] = useState<ProvisionalPart | null>(null);
  const [search, setSearch] = useState("");
  const found = useCatalogSearch(search);
  const results = [...(chosen ? [chosen] : []), ...found.items.filter((item) => item.gtin13 !== chosen?.gtin13)];
  const foundParts = useProvisionalParts(search);
  const parts = [...(chosenPart ? [chosenPart] : []), ...foundParts.filter((part) => part.gtin13 !== chosenPart?.gtin13)];
  const [gtin13, setGtin13] = useState(start.gtin13);
  const [name, setName] = useState(start.name);
  const [categoryId, setCategoryId] = useState(start.categoryId);
  const [subcategoryId, setSubcategoryId] = useState(start.subcategoryId);
  const [usage, setUsage] = useState(start.usage);
  const [factor, setFactor] = useState<number | string>(start.conversionFactor);
  const conversionFactor = Number(factor) || 1;
  const converted = convertedQuantity(quantity, conversionFactor);
  const whole = Number.isInteger(converted);
  // Null until the manager edits it, while the field shows the suggestion for a part-unit result.
  const [typedCount, setTypedCount] = useState<number | string | null>(start.stockCount);
  const count = typedCount ?? (whole ? "" : suggestedStockCount(converted));
  const countMissing = count === "" && !whole;
  /** A count belongs to one item and factor, so changing either drops it; going back to the line's own restores its count. */
  const resetCount = (item: string | null, itemFactor: number | string) =>
    setTypedCount(item !== null && item === start.gtin13 && Number(itemFactor) === start.conversionFactor ? start.stockCount : null);
  const categories = useLoad<CategoryOption[]>("/api/catalog/categories");
  const subcategories = useLoad<SubcategoryOption[]>("/api/catalog/subcategories");
  const categoryOptions = (categories.data ?? []).map((c) => ({ value: String(c.id), label: `${c.letter} — ${c.name}` }));
  const subcategoryOptions = (subcategories.data ?? [])
    .filter((s) => String(s.categoryId) === categoryId)
    .map((s) => ({ value: String(s.id), label: `${String(s.number).padStart(2, "0")} — ${s.name}` }));
  const fields = { gtin13, name, categoryId, subcategoryId, usage, conversionFactor, stockCount: count === "" ? null : Number(count) };
  // The preview reads a typed 0 as 1; the body carries the 0, for the schema to refuse.
  const body = lineFormBody(form, { ...fields, conversionFactor: factor === "" ? 1 : Number(factor) });
  const refused = body && lineFormErrors(form, body);
  const canSave = body !== null && !countMissing && !lineFormUnchanged(form, start, fields);

  return (
    <Stack gap={4}>
      {form === "associate" ? (
        <>
          <TextInput
            size="xs"
            placeholder="Search the catalog by name, Part ID or category"
            value={search}
            onChange={(e) => setSearch(e.currentTarget.value)}
            error={found.error ? `Couldn't search the catalog: ${found.error}` : refused?.gtin13}
            miw={320}
          />
          {gtin13 && !chosen && !chosenPart && <Text size="xs" c="dimmed">Keeps {formatGtinDisplay(gtin13)} unless you choose another item</Text>}
          {catalogSearchTerm(search) === null && <Text size="xs" c="dimmed">Type at least {MIN_CATALOG_SEARCH_LENGTH} characters</Text>}
          {found.answered && !found.error && results.length + parts.length === 0 && <Text size="xs" c="dimmed">No matching catalog items</Text>}
          {results.length + parts.length > 0 && (
            <ScrollArea.Autosize mah={220}>
              <Radio.Group
                aria-label="Catalog items"
                value={gtin13}
                onChange={(v) => {
                  setChosen(results.find((item) => item.gtin13 === v) ?? null);
                  setChosenPart(parts.find((part) => part.gtin13 === v) ?? null);
                  setGtin13(v);
                  resetCount(v, factor);
                }}
              >
                <Stack gap={6} py={4}>
                  {results.map((item) => <Radio key={item.gtin13} size="xs" value={item.gtin13} label={catalogItemLabel(item)} />)}
                  {parts.length > 0 && <Text size="xs" fw={500}>Your local and pending parts</Text>}
                  {parts.map((part) => <Radio key={part.gtin13} size="xs" value={part.gtin13} label={provisionalPartLabel(part)} />)}
                </Stack>
              </Radio.Group>
            </ScrollArea.Autosize>
          )}
          <Group>
            <Button size="xs" variant="light" onClick={() => { setName(search.trim() || name); setForm("propose"); resetCount(null, factor); }}>Propose new item</Button>
          </Group>
        </>
      ) : (
        <>
          {start.name && <Text size="xs" c="dimmed">Choose the category, subcategory and usage again</Text>}
          <TextInput size="xs" placeholder="Proposed name" value={name} onChange={(e) => setName(e.currentTarget.value)} error={refused?.proposedName} />
          <Select
            size="xs"
            placeholder="Category"
            data={categoryOptions}
            value={categoryId}
            onChange={(v) => { setCategoryId(v); setSubcategoryId(null); }}
            searchable
            error={categories.error ? `Couldn't load categories: ${categories.error}` : refused?.proposedCategoryId}
            nothingFoundMessage="No categories — add them in Categories"
          />
          <Select
            size="xs"
            placeholder={categoryId ? "Subcategory" : "Choose a category first"}
            data={subcategoryOptions}
            value={subcategoryId}
            onChange={setSubcategoryId}
            disabled={!categoryId}
            searchable
            error={subcategories.error ? `Couldn't load subcategories: ${subcategories.error}` : refused?.proposedSubcategoryId}
            nothingFoundMessage="No subcategories for this category"
          />
          <Select size="xs" placeholder="Usage behavior" data={[...USAGE_BEHAVIORS]} value={usage} onChange={setUsage} error={refused?.proposedUsageBehavior} />
        </>
      )}
      <NumberInput
        size="xs"
        label="Units per receipt unit"
        error={refused?.conversionFactor}
        min={1}
        clampBehavior="none"
        allowDecimal={false}
        allowNegative={false}
        value={factor}
        onChange={(v) => { setFactor(v); resetCount(form === "associate" ? gtin13 : null, v); }}
      />
      <NumberInput
        size="xs"
        label="Stock count"
        description={whole
          ? `${conversionMath(quantity, conversionFactor)}. Enter a count only to add a different number to stock.`
          : `${conversionMath(quantity, conversionFactor)}, which isn't a whole number. Save adds this count to stock; change it if it's wrong.`}
        error={countMissing ? "Enter a whole number, or mark the line not inventory" : refused?.stockCount}
        min={1}
        max={MAX_STOCK_COUNT}
        clampBehavior="none"
        allowDecimal={false}
        allowNegative={false}
        value={count}
        onChange={setTypedCount}
      />
      <Group gap={4}>
        <Button
          size="xs"
          loading={busy}
          disabled={!canSave}
          onClick={() => { if (body && !refused) onSubmit(form, body); }}
        >
          Save
        </Button>
        <Button size="xs" variant="subtle" onClick={form === "propose" ? () => { setForm("associate"); resetCount(gtin13, factor); } : onCancel}>Cancel</Button>
        {onNonInventory && (
          <Button size="xs" variant="subtle" color="gray" loading={busy} onClick={onNonInventory}>Not inventory</Button>
        )}
      </Group>
    </Stack>
  );
}
