"use client";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { Alert, Button, Group, NativeSelect, NumberInput, TextInput, Title } from "@mantine/core";
import { paged, Pager, useSetUrlFilters, useUrlPage } from "@checkin/component-ui";
import { centsToDollars, dollarsToCents } from "@checkin/money";
import { STATE_LABELS, useLoad, useRoles, type ReceiptListRow } from "../components/api";
import ReceiptTable from "../components/ReceiptTable";
import { reviewDetailHref } from "../components/reviewQueue";

/** The URL keys this page filters on; each is passed to GET /api/receipts as is. */
const KEYS = ["retailer", "from", "to", "minCents", "maxCents", "state"] as const;
type Filters = Record<(typeof KEYS)[number], string>;

const STATE_OPTIONS = [{ value: "", label: "Any state" }, ...Object.entries(STATE_LABELS).map(([value, label]) => ({ value, label }))];

const dollars = (cents: string) => (cents === "" ? "" : centsToDollars(Number(cents)));
const centsOf = (value: string | number) => (value === "" ? "" : String(dollarsToCents(value)));

/**
 * /receipts/all — every receipt in the org, uploaded, mailed or imported, newest first, one page at a
 * time. FINANCE and BOARD search it by retailer, receipt date, total and state; the server filters.
 */
export default function AllReceiptsPage() {
  const { isFinance, isBoard } = useRoles();
  const params = useSearchParams();
  const setFilters = useSetUrlFilters();
  const [page, setPage] = useUrlPage();
  const read = (k: keyof Filters) => params?.get(k) ?? "";
  const applied: Filters = { retailer: read("retailer"), from: read("from"), to: read("to"), minCents: read("minCents"), maxCents: read("maxCents"), state: read("state") };
  const [draft, setDraft] = useState<Filters>(applied);
  const query = new URLSearchParams(KEYS.flatMap((k) => (applied[k] ? [[k, applied[k]]] : []))).toString();
  const list = useLoad<ReceiptListRow[]>(isFinance || isBoard ? paged(query ? `?${query}` : "", page) : null, { keepPrevious: true });
  const set = (key: keyof Filters) => (value: string) => setDraft((d) => ({ ...d, [key]: value }));

  if (!isFinance && !isBoard) return <Alert color="yellow">All receipts is open to finance and the Board.</Alert>;
  return (
    <>
      <Title order={3} mb="md">All receipts</Title>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setFilters(draft);
        }}
      >
        <Group align="end" mb="md" wrap="wrap">
          <TextInput label="Retailer" value={draft.retailer} onChange={(e) => set("retailer")(e.currentTarget.value)} />
          <TextInput label="Receipt date from" type="date" value={draft.from} onChange={(e) => set("from")(e.currentTarget.value)} />
          <TextInput label="to" type="date" value={draft.to} onChange={(e) => set("to")(e.currentTarget.value)} />
          <NumberInput label="Total from ($)" min={0} decimalScale={2} value={dollars(draft.minCents)} onChange={(v) => set("minCents")(centsOf(v))} w={130} />
          <NumberInput label="to ($)" min={0} decimalScale={2} value={dollars(draft.maxCents)} onChange={(v) => set("maxCents")(centsOf(v))} w={130} />
          <NativeSelect label="State" data={STATE_OPTIONS} value={draft.state} onChange={(e) => set("state")(e.currentTarget.value)} />
          <Button type="submit">Search</Button>
        </Group>
      </form>
      {list.error && <Alert color="red" mb="md">{list.error}</Alert>}
      {list.data && <ReceiptTable rows={list.data} detailHref={(id) => reviewDetailHref(id, "")} />}
      <Pager page={page} onChange={setPage} rows={list.data} />
    </>
  );
}
