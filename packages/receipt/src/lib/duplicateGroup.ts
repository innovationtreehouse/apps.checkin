import { db, type Db, type Tx } from "../db";
import { Prisma } from "../generated/prisma/client";
import { ports } from "../runtime";
import type { ReceiptAuditAction } from "./auditActions";
import { day, describeKept, describeReceipt, REJECTED_AS_COPY } from "./describeReceipt";
import { BODY_COPY_DISCARDED } from "./receipt-flow";
import { STATE_LABELS } from "./stateLabels";

/** `copyOfId` names the receipt kept in place of a member rejected as a copy. */
export type DuplicateMember = { id: string; state: string; label: string; copyOfId: string | null; uploaderName?: string | null };
/** The viewed receipt and every member not dismissed against it, in upload order, and the ones dismissed. */
export type DuplicateGroup = { members: DuplicateMember[]; dismissed: string[] };

type Node = { id: string; state: string; uploadedAt: Date; pushedAt: Date | null };
type Client = Db | Tx;

const isLive = (n: Pick<Node, "state">) => n.state !== "discarded";
const byUpload = (a: Node, b: Node) => a.uploadedAt.getTime() - b.uploadedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

type NumberColumn = "order_number" | "receipt_number";

/** An order or receipt number, case-folded with all whitespace and a leading `#` dropped. */
const foldedNumber = (side: "d" | "o", column: NumberColumn) =>
  Prisma.raw(`regexp_replace(lower(regexp_replace(${side}.${column}, '\\s+', '', 'g')), '^#', '')`);
const sameNumber = (column: NumberColumn) =>
  Prisma.sql`(${foldedNumber("d", column)} <> '' AND ${foldedNumber("d", column)} = ${foldedNumber("o", column)})`;

/**
 * Every receipt matching one of `ids` on any tier, in either direction, minus pairs a person
 * decided are different purchases. A mailed body discarded as a copy of its own message's
 * attachment matches nothing, and one still waiting on its message (`settleMessage`) is not met
 * from that message's other files. Retailers compare case- and whitespace-folded on both sides, and
 * order and receipt numbers as `foldedNumber`; an empty retailer, or a number empty once folded,
 * matches nothing.
 */
async function matchesOf(client: Client, orgId: string, ids: string[]): Promise<Node[]> {
  return client.$queryRaw<Node[]>`
    SELECT DISTINCT o.id, o.stage::text AS state, ro.uploaded_at AS "uploadedAt", ro.pushed_at AS "pushedAt"
    FROM receipt_details d
    JOIN receipts r ON r.id = d.id
    JOIN receipt_details o ON o.org_id = d.org_id AND o.id <> d.id
    JOIN receipts ro ON ro.id = o.id
    WHERE d.org_id = ${orgId} AND d.id = ANY(${ids})
      AND (
        r.file_hash = ro.file_hash
        OR (
          btrim(d.retailer) <> ''
          AND lower(btrim(regexp_replace(d.retailer, '\\s+', ' ', 'g'))) = lower(btrim(regexp_replace(o.retailer, '\\s+', ' ', 'g')))
          AND (
            (d.receipt_date = o.receipt_date AND d.receipt_total_cents = o.receipt_total_cents)
            OR ${sameNumber("order_number")}
            OR ${sameNumber("receipt_number")}
          )
        )
      )
      AND NOT EXISTS (SELECT 1 FROM receipt_audit_log a WHERE a.receipt_id IN (d.id, o.id) AND a.action = ${BODY_COPY_DISCARDED})
      AND NOT (
        o.stage = 'uploaded' AND ro.mime_type = 'text/plain'
        AND EXISTS (
          SELECT 1 FROM receipt_mail_items mo
          JOIN receipt_mail_items md ON md.org_id = mo.org_id AND md.gmail_message_id = mo.gmail_message_id
          WHERE mo.receipt_id = o.id AND md.receipt_id = d.id
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM receipt_pair_decisions p
        WHERE p.kind = 'different' AND p.receipt_id = LEAST(d.id, o.id) AND p.other_receipt_id = GREATEST(d.id, o.id)
      )`;
}

/**
 * The live receipts connected to `start` through live matches, and the discarded receipts
 * matching any of them. A discarded receipt joins a group but never links one.
 */
async function component(client: Client, orgId: string, start: Node): Promise<{ live: Map<string, Node>; discarded: Map<string, Node> }> {
  const live = new Map([[start.id, start]]);
  const discarded = new Map<string, Node>();
  let frontier = [start.id];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const node of await matchesOf(client, orgId, frontier)) {
      if (!isLive(node)) discarded.set(node.id, node);
      else if (!live.has(node.id)) {
        live.set(node.id, node);
        next.push(node.id);
      }
    }
    frontier = next;
  }
  return { live, discarded };
}

export { describeKept, describeReceipt };

/** Each receipt's description by id, for labels and messages. */
export async function describeReceipts(client: Client, ids: string[]): Promise<Map<string, string>> {
  const rows = await client.receiptDetail.findMany({ where: { id: { in: ids } }, select: { id: true, retailer: true, receiptDate: true, receiptTotalCents: true, currency: true } });
  return new Map(rows.map((r) => [r.id, describeReceipt(r)]));
}

/**
 * How each member is shown: its state, with the date and reason of a rejection or withdrawal. A
 * member rejected as a copy names the receipt kept in its place.
 */
async function labels(client: Client, nodes: Node[]): Promise<Map<string, Omit<DuplicateMember, "id" | "state">>> {
  const ended = nodes.filter((n) => n.state === "rejected" || n.state === "discarded").map((n) => n.id);
  const logs = await client.receiptAuditLog.findMany({
    where: { receiptId: { in: ended }, action: { in: ["reject_financial", "discarded", BODY_COPY_DISCARDED, "duplicate_pair_copy_of"] satisfies ReceiptAuditAction[] } },
    orderBy: [{ changedAt: "asc" }, { id: "asc" }],
  });
  const last = new Map(logs.map((l) => [`${l.receiptId}:${l.action}`, l]));
  const lastOf = (n: Node, action: ReceiptAuditAction) => last.get(`${n.id}:${action}`);
  const copies = await client.receiptPairDecision.findMany({ where: { kind: "copy_of", copyReceiptId: { in: ended } } });
  const keptOf = new Map(copies.map((p) => [p.copyReceiptId, p.receiptId === p.copyReceiptId ? p.otherReceiptId : p.receiptId]));
  const timeZone = await ports().orgDates.timeZone();
  const text = (n: Node): string => {
    if (n.state === "rejected") {
      const log = lastOf(n, "reject_financial");
      const keptId = keptOf.get(n.id);
      // A member already rejected when Keep this one recorded it as a copy keeps its own reason.
      const recorded = lastOf(n, "duplicate_pair_copy_of");
      if (keptId && (!log || !recorded || log.id > recorded.id)) return `${REJECTED_AS_COPY}${describeKept(keptId)}`;
      return log ? `Rejected on ${day(log.changedAt, timeZone)}: ${log.valueAfter ?? ""}` : "Rejected";
    }
    if (n.state === "discarded") {
      if (lastOf(n, BODY_COPY_DISCARDED)) return "Discarded at mail intake as a copy of its attachment";
      const log = lastOf(n, "discarded");
      return log ? `Withdrawn by its submitter on ${day(log.changedAt, timeZone)}` : "Withdrawn by its submitter";
    }
    if (n.state === "receipt_finalized") return n.pushedAt ? "Finalized · Sent to expenses" : "Finalized";
    return STATE_LABELS[n.state] ?? n.state;
  };
  return new Map(nodes.map((n) => [n.id, { label: text(n), copyOfId: (n.state === "rejected" && keptOf.get(n.id)) || null }]));
}

/** The live receipts joined to `id` by matches, dismissals against it included: the whole group a queue row stands for. */
export async function liveGroup(orgId: string, id: string, client: Client = db): Promise<Array<{ id: string; state: string }>> {
  const [start] = await client.$queryRaw<Node[]>`
    SELECT d.id, d.stage::text AS state, r.uploaded_at AS "uploadedAt", r.pushed_at AS "pushedAt"
    FROM receipt_details d JOIN receipts r ON r.id = d.id
    WHERE d.id = ${id} AND d.org_id = ${orgId}`;
  if (!start) return [];
  return [...(await component(client, orgId, start)).live.values()].map((n) => ({ id: n.id, state: n.state }));
}

/**
 * The duplicate group of a receipt, computed from the data on every read: every
 * receipt joined to it by matches, symmetric and transitive, in upload order. A discarded
 * receipt raises no flag, so it shows only beside two live members that match. Members
 * dismissed against the viewed receipt are left out of its view and listed in `dismissed`.
 */
export async function duplicateGroup(orgId: string, id: string, client: Client = db): Promise<DuplicateGroup | null> {
  const [viewed] = await client.$queryRaw<Node[]>`
    SELECT d.id, d.stage::text AS state, r.uploaded_at AS "uploadedAt", r.pushed_at AS "pushedAt"
    FROM receipt_details d JOIN receipts r ON r.id = d.id
    WHERE d.id = ${id} AND d.org_id = ${orgId}`;
  if (!viewed) return null;

  const decided = await client.receiptPairDecision.findMany({
    where: { orgId, kind: "different", OR: [{ receiptId: id }, { otherReceiptId: id }] },
    select: { receiptId: true, otherReceiptId: true },
  });
  const dismissedIds = new Set(decided.map((p) => (p.receiptId === id ? p.otherReceiptId : p.receiptId)));

  const live = new Map<string, Node>();
  const discarded = new Map<string, Node>();
  const starts = isLive(viewed) ? [viewed] : (await matchesOf(client, orgId, [id])).filter(isLive);
  for (const start of starts) {
    if (live.has(start.id)) continue;
    const found = await component(client, orgId, start);
    if (found.live.size < 2) continue;
    for (const [k, n] of found.live) live.set(k, n);
    for (const [k, n] of found.discarded) discarded.set(k, n);
  }

  const members = new Map([...live, ...discarded]);
  members.set(viewed.id, viewed);
  for (const other of dismissedIds) members.delete(other);
  const shown = [...members.values()].filter(isLive).length >= 2 ? [...members.values()].sort(byUpload) : [viewed];

  const dismissedRows = dismissedIds.size === 0
    ? []
    : await client.receipt.findMany({ where: { id: { in: [...dismissedIds] } }, select: { id: true, uploadedAt: true }, orderBy: [{ uploadedAt: "asc" }, { id: "asc" }] });
  const label = await labels(client, shown);
  return {
    members: shown.map((n) => ({ id: n.id, state: n.state, label: n.state, copyOfId: null, ...label.get(n.id) })),
    dismissed: dismissedRows.map((r) => r.id),
  };
}
