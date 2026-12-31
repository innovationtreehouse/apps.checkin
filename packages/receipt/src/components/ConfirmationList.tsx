"use client";
import { useState } from "react";
import { Alert, Badge, Button, Paper, Stack, Table, Text, Textarea } from "@mantine/core";
import { send, useLoad, type ReceiptConfirmation, type ReceiptListRow } from "./api";
import { formatCents } from "@checkin/money";
import { shownFigures } from "../lib/shownFigures";

/** A reimbursement's confirm is the submitter's signature on its lines and amounts. */
export const CONFIRM_AS_READ = "These lines and amounts are right";

const CHANGED_FIELD_LABELS: Record<string, string> = {
  lineItems: "line items",
  receiptDate: "receipt date",
  currency: "currency",
  shippingCents: "shipping",
  taxCents: "tax",
  tipCents: "tip",
  feeCents: "fee",
  discountCents: "discount",
  receiptTotalCents: "total",
  reimbursee: "reimbursee",
};

/** The dollar total of a receipt in another currency: what it is approved, reimbursed and posted as. */
export function DollarTotal({ cents }: { cents: number }) {
  return <Text>In US dollars: <Text span fw={600}>{formatCents(cents)}</Text>, entered by finance from the card or bank statement</Text>;
}

/** A reimbursement for someone other than its uploader: the person reimbursed confirms it. */
export function confirmedByReimbursee(r: Pick<ReceiptListRow, "needsReimbursement" | "reimburseePersonId" | "uploadedByUserId">): boolean {
  return r.needsReimbursement && r.reimburseePersonId != null && r.reimburseePersonId !== r.uploadedByUserId;
}

/**
 * Reimbursements waiting for the caller to confirm them as read: as the person reimbursed, or as a
 * Board member on behalf of someone with no account, which takes the Board member's reason.
 * Renders `empty` when none waits.
 */
export default function ConfirmationList({ empty = null }: { empty?: React.ReactNode }) {
  const list = useLoad<ReceiptConfirmation[]>("/confirmations");
  const [reasons, setReasons] = useState<Record<string, string>>({});
  if (list.error) return <Alert color="red" mb="md">{list.error}</Alert>;
  if (!list.data) return null;
  if (list.data.length === 0) return <>{empty}</>;
  const confirm = async (c: ReceiptConfirmation) => {
    const body = { shown: shownFigures(c), ...(c.onBehalf ? { reason: reasons[c.id]?.trim() } : {}) };
    await send(`/${c.id}/confirmation`, "POST", body, "Confirmed", "Couldn't confirm this receipt", { runsFlow: true });
    // A refusal reloads too: the receipt may have changed since it was shown.
    list.reload();
  };
  return (
    <Stack mb="lg">
      {list.data.map((c) => (
        <Paper key={c.id} withBorder p="sm">
          <Stack gap="xs">
            <Text fw={500}>
              {c.retailer ?? "—"}, {c.receiptDate ?? "—"}: {formatCents(c.receiptTotalCents, c.currency)} (tax {formatCents(c.taxCents, c.currency)}, shipping {formatCents(c.shippingCents, c.currency)}
              {c.tipCents ? `, tip ${formatCents(c.tipCents, c.currency)}` : ""}
              {c.feeCents ? `, fee ${formatCents(c.feeCents, c.currency)}` : ""}
              {c.discountCents ? `, discount ${formatCents(c.discountCents, c.currency)}` : ""})
              {c.onBehalf && <Badge ml="xs" size="sm">For a person with no account</Badge>}
            </Text>
            {c.usdTotalCents != null && <DollarTotal cents={c.usdTotalCents} />}
            {c.changedFields.length > 0 && (
              <Alert color="orange">
                Finance changed this receipt; confirm it again. Changed: {c.changedFields.map((f) => CHANGED_FIELD_LABELS[f] ?? f).join(", ")}.
              </Alert>
            )}
            <Table>
              <Table.Thead>
                <Table.Tr><Table.Th>Item</Table.Th><Table.Th>Qty</Table.Th><Table.Th>Total</Table.Th></Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {c.lineItems.map((l) => (
                  <Table.Tr key={l.id}>
                    <Table.Td>{l.description}</Table.Td>
                    <Table.Td>{l.quantity}</Table.Td>
                    <Table.Td>{formatCents(l.totalPriceCents, c.currency)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
            {c.onBehalf && (
              <Textarea
                label="Why the Board confirms on their behalf"
                required
                autosize
                value={reasons[c.id] ?? ""}
                onChange={(e) => {
                  const value = e.currentTarget.value;
                  setReasons((r) => ({ ...r, [c.id]: value }));
                }}
              />
            )}
            <Button size="xs" w="fit-content" disabled={c.onBehalf && !reasons[c.id]?.trim()} onClick={() => void confirm(c)}>
              {CONFIRM_AS_READ}
            </Button>
          </Stack>
        </Paper>
      ))}
    </Stack>
  );
}
