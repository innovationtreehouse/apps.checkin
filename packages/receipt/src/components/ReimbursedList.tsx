"use client";
import Link from "next/link";
import { Alert, Anchor, Table, Text } from "@mantine/core";
import { latestOutcome, receiptStateLabel, useLoad, type PurchaseOutcomeView } from "./api";
import { totalText } from "../lib/usDollars";
import type { CurrencyCode } from "@checkin/money";

/** A reimbursement naming the caller that someone else uploaded, at any stage. */
export interface ReimbursedRow {
  id: string;
  state: string;
  retailer: string | null;
  receiptDate: string | null;
  /** Checked when a receipt is saved; nothing checks the stored code again before it gets here. */
  currency?: CurrencyCode;
  receiptTotalCents: number | null;
  usdTotalCents?: number | null;
  rejectionReason: string | null;
  reimbursement: { paidOn: string | null; statusUnavailable?: boolean };
  purchaseOutcome: PurchaseOutcomeView;
}

function status(r: ReimbursedRow): { text: string; color?: string } {
  if (r.state === "rejected") return { text: `Rejected: ${r.rejectionReason ?? "no reason was recorded"}`, color: "red" };
  if (r.state !== "receipt_finalized") return { text: receiptStateLabel(r, { viewerIsSubmitter: false }) };
  const step = latestOutcome(r.purchaseOutcome);
  if (!step) return { text: "Receipt finalized" };
  const notes = step.notes.length ? `: ${step.notes.join("; ")}` : "";
  return { text: `${step.label}${notes}`, color: step.tone === "refused" ? "red" : step.tone === "done" ? "green" : undefined };
}

function paid(r: ReimbursedRow): string {
  if (r.state === "rejected" || r.state === "discarded") return "—";
  if (r.reimbursement.paidOn) return `Paid on ${r.reimbursement.paidOn}`;
  return r.reimbursement.statusUnavailable ? "Payment status unavailable" : "Not yet paid";
}

/** Reimbursements someone else uploaded for the caller, read only: where each stands, and what finance and the approvers did with it. Each row opens its receipt. */
export default function ReimbursedList() {
  const rows = useLoad<ReimbursedRow[]>("/reimbursements");
  if (rows.error) return <Alert color="red">{rows.error}</Alert>;
  if (!rows.data) return null;
  if (rows.data.length === 0) return <Text c="dimmed">No one else has uploaded a receipt reimbursing you.</Text>;
  return (
    <Table.ScrollContainer minWidth={560}>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Date</Table.Th>
            <Table.Th>Retailer</Table.Th>
            <Table.Th>Total</Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th>Reimbursement</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.data.map((r) => {
            const s = status(r);
            return (
              <Table.Tr key={r.id}>
                <Table.Td>
                  <Anchor component={Link} href={`/receipts/${r.id}`}>{r.receiptDate ?? "No date"}</Anchor>
                </Table.Td>
                <Table.Td>{r.retailer ?? "—"}</Table.Td>
                <Table.Td>{totalText(r)}</Table.Td>
                <Table.Td><Text size="sm" c={s.color}>{s.text}</Text></Table.Td>
                <Table.Td>{paid(r)}</Table.Td>
              </Table.Tr>
            );
          })}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}
