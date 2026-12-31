"use client";
import { useEffect, useState } from "react";
import { useOrgTimeZone, useViewer, useUrlPage, showError, showSuccess, showWarning } from "@checkin/component-ui";
import { ActionIcon, Badge, Button, Checkbox, Group, NumberInput, Paper, Select, Stack, Table, Text, TextInput, Title } from "@mantine/core";
import { act, api, errorMessage, isRefusal, loadError, paged, useLoad, useWhen } from "../components/api";
import { bodyErrors, type BodyErrors } from "../components/bodyErrors";
import {
  ManualInKindInputSchema, MAX_IN_KIND_DESCRIPTION, MAX_IN_KIND_LINE_QUANTITY, MAX_IN_KIND_LINE_VALUE_CENTS, MAX_IN_KIND_LINES, MAX_IN_KIND_TOTAL_CENTS,
} from "../lib/in-kind-schemas";
import { formatGtinDisplay } from "@checkin/gtin";
import { dollarsToCents, formatCents } from "@checkin/money";
import { DONOR_COMPANY_MAX, DONOR_EMAIL_MAX, DONOR_NAME_MAX, DonorEmailSchema, NO_DONOR_EMAIL_LABEL } from "@checkin/receipt-types";
import { LoadError, Pager } from "@checkin/component-ui";

interface LineRow { id: number; gtin13: string; description: string | null; quantity: number; valueCents: number | null; suggestedValueCents: number | null }
interface DonationRow {
  id: number;
  donationDate: string;
  recordedByUsername: string | null;
  recordedAt: string;
  inventoryLoadedAt: string | null;
  lines: LineRow[];
  /** Present only in the finance and board views. */
  donorFirstName?: string;
  donorLastName?: string;
  donorCompanyName?: string | null;
}
interface CatalogItem { gtin13: string; name: string }
interface FormLine { gtin13: string; name: string; description: string; quantity: number; suggestedDollars: number | null }

const GIFT_WORDS = {
  "donor.firstName": `Enter a first name of at most ${DONOR_NAME_MAX} characters`,
  "donor.lastName": `Enter a last name of at most ${DONOR_NAME_MAX} characters`,
  "donor.companyName": `Enter at most ${DONOR_COMPANY_MAX} characters`,
  "donor.email": `Enter a valid email address of at most ${DONOR_EMAIL_MAX} characters`,
  donationDate: "Enter a real date with a four-digit year",
  "lines.description": `Enter at most ${MAX_IN_KIND_DESCRIPTION} characters`,
  "lines.quantity": `Enter a whole number from 1 to ${MAX_IN_KIND_LINE_QUANTITY.toLocaleString("en-US")}`,
  "lines.suggestedValueCents": `Enter a value from $0.00 to ${formatCents(MAX_IN_KIND_LINE_VALUE_CENTS)}`,
  lines: `One gift holds at most ${MAX_IN_KIND_LINES} items`,
  "lines:custom": `The suggested values can total at most ${formatCents(MAX_IN_KIND_TOTAL_CENTS)}`,
};

/** An amount too large to convert is passed on as it is, for the schema to refuse. */
const suggestedCents = (dollars: number) => (Number.isFinite(dollars) ? dollarsToCents(dollars) : dollars);

// en-CA formats as YYYY-MM-DD.
const todayIn = (timeZone: string) => new Date().toLocaleDateString("en-CA", { timeZone });

/**
 * Whether the session may record. Mirrors the write routes' gate (FINANCE,
 * OPERATIONS or INVENTORY_MANAGER; BOARD reads only).
 */
function useCanRecord(): boolean {
  const viewer = useViewer();
  return !!viewer?.isFinance || !!viewer?.isOperations || !!viewer?.isInventoryManager;
}

/** Catalog items matching the typed text, from the catalog's own search route. */
function useCatalogSearch(q: string): CatalogItem[] {
  const [items, setItems] = useState<CatalogItem[]>([]);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    let live = true;
    const t = setTimeout(() => {
      api<CatalogItem[]>(`/api/catalog/items?q=${encodeURIComponent(term)}&limit=20`)
        .then((rows) => { if (live) setItems(rows); })
        .catch(() => { if (live) setItems([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  return items;
}

/** /donations/in-kind-gifts — goods given without a receipt: record each item and quantity, then load it into stock. Finance sets the value when accepting. */
export default function ManualInKindPage() {
  const when = useWhen();
  const timeZone = useOrgTimeZone();
  const canRecord = useCanRecord();
  const [page, setPage] = useUrlPage();
  const rows = useLoad<DonationRow[]>(paged("/in-kind/manual", page), { keepPrevious: true });

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [companyName, setCompanyName] = useState("");
  const [email, setEmail] = useState("");
  const [noEmail, setNoEmail] = useState(false);
  const [donationDate, setDonationDate] = useState(() => todayIn(timeZone));
  const [lines, setLines] = useState<FormLine[]>([]);
  const [search, setSearch] = useState("");
  const found = useCatalogSearch(search);
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<ReadonlySet<number>>(new Set());

  function retryLoad(id: number) {
    const load = () =>
      api(`/in-kind/manual/${id}/load-inventory`, { method: "POST" }).catch((e: unknown) => {
        if (isRefusal(e)) setRefused((ids) => new Set(ids).add(id));
        throw loadError(e);
      });
    return act(load, "Loaded into inventory", rows.reload);
  }

  const showDonor = (rows.data ?? []).some((r) => r.donorLastName !== undefined);
  const emailReady = noEmail || DonorEmailSchema.safeParse(email).success;
  const ready = firstName.trim() !== "" && lastName.trim() !== "" && emailReady && lines.length > 0 && !!donationDate;
  const body = {
    donor: { firstName: firstName.trim(), lastName: lastName.trim(), companyName: companyName.trim() || null, email: noEmail ? null : email, noEmail },
    donationDate,
    lines: lines.map((l) => ({
      gtin13: l.gtin13,
      quantity: l.quantity,
      description: l.description.trim() || null,
      suggestedValueCents: l.suggestedDollars === null ? null : suggestedCents(l.suggestedDollars),
    })),
  };
  const refusedBody = ready ? bodyErrors(ManualInKindInputSchema, body, GIFT_WORDS) : null;
  const errors: BodyErrors = refusedBody ?? {};
  const giftError = errors.lines ?? errors.form;

  function addItem(gtin13: string | null) {
    const item = found.find((i) => i.gtin13 === gtin13);
    if (item && !lines.some((l) => l.gtin13 === item.gtin13)) {
      setLines([...lines, { gtin13: item.gtin13, name: item.name, description: item.name, quantity: 1, suggestedDollars: null }]);
    }
    setSearch("");
  }

  function setLine(i: number, patch: Partial<FormLine>) {
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  }

  async function record() {
    if (refusedBody) return;
    setSaving(true);
    try {
      const res = await api<{ inventoryLoaded: boolean }>("/in-kind/manual", { method: "POST", body: JSON.stringify(body) });
      setFirstName(""); setLastName(""); setCompanyName(""); setEmail(""); setNoEmail(false); setDonationDate(todayIn(timeZone)); setLines([]);
      if (res.inventoryLoaded) showSuccess("Gift recorded and loaded into inventory");
      else showWarning("Gift recorded, but loading it into inventory failed. Use Retry load in the list.", { autoClose: 4000 });
      rows.reload();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <Title order={3} mb="md">In-kind gifts without a receipt</Title>
      {canRecord && (
        <Paper withBorder p="md" radius="md" mb="md" maw={820}>
          <Stack>
            <Text size="sm" c="dimmed">
              Enter who gave the goods. You cannot record a gift from yourself or your own household. A value is optional:
              it is a suggestion, and finance sets the value when accepting the gift.
            </Text>
            <Group grow align="flex-start">
              <TextInput label="Donor first name" required maxLength={DONOR_NAME_MAX} value={firstName} onChange={(e) => setFirstName(e.currentTarget.value)} error={errors["donor.firstName"]} />
              <TextInput label="Donor last name" required maxLength={DONOR_NAME_MAX} value={lastName} onChange={(e) => setLastName(e.currentTarget.value)} error={errors["donor.lastName"]} />
              <TextInput label="Company (optional)" maxLength={DONOR_COMPANY_MAX} value={companyName} onChange={(e) => setCompanyName(e.currentTarget.value)} error={errors["donor.companyName"]} />
              <TextInput label="Date given" type="date" required value={donationDate} onChange={(e) => setDonationDate(e.currentTarget.value)} error={errors.donationDate} />
            </Group>
            <Group grow align="flex-start">
              <TextInput
                label="Donor's email"
                description="The gift receipt goes here"
                type="email"
                required={!noEmail}
                disabled={noEmail}
                maxLength={DONOR_EMAIL_MAX}
                value={noEmail ? "" : email}
                onChange={(e) => setEmail(e.currentTarget.value)}
                error={errors["donor.email"]}
              />
              <Checkbox
                mt="lg"
                label={NO_DONOR_EMAIL_LABEL}
                checked={noEmail}
                onChange={(e) => {
                  setNoEmail(e.currentTarget.checked);
                  if (e.currentTarget.checked) setEmail("");
                }}
              />
            </Group>
            <Select
              label="Add a catalog item"
              placeholder="Search by name or Part ID"
              searchable
              searchValue={search}
              onSearchChange={setSearch}
              data={found.map((i) => ({ value: i.gtin13, label: `${i.name} (${formatGtinDisplay(i.gtin13)})` }))}
              value={null}
              onChange={addItem}
              filter={({ options }) => options}
              nothingFoundMessage={search.trim().length < 2 ? "Type at least two characters" : "No matching items"}
            />
            {lines.length > 0 && (
              <Table>
                <Table.Thead>
                  <Table.Tr><Table.Th>Item</Table.Th><Table.Th>Description</Table.Th><Table.Th>Quantity</Table.Th><Table.Th>Suggested total value ($)</Table.Th><Table.Th /></Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                  {lines.map((l, i) => (
                    <Table.Tr key={l.gtin13}>
                      <Table.Td>{l.name}</Table.Td>
                      <Table.Td>
                        <TextInput
                          aria-label={`Description of ${l.name}`}
                          description="Describe the goods, not the donor"
                          maxLength={MAX_IN_KIND_DESCRIPTION}
                          value={l.description}
                          onChange={(e) => setLine(i, { description: e.currentTarget.value })}
                          error={errors[`lines.${i}.description`]}
                        />
                      </Table.Td>
                      <Table.Td>
                        <NumberInput
                          aria-label={`Quantity of ${l.name}`}
                          min={1}
                          clampBehavior="none"
                          allowDecimal={false}
                          value={l.quantity}
                          onChange={(v) => setLine(i, { quantity: Number(v) || 1 })}
                          error={errors[`lines.${i}.quantity`]}
                          w={100}
                        />
                      </Table.Td>
                      <Table.Td>
                        <NumberInput
                          aria-label={`Suggested total value of ${l.name}`}
                          min={0}
                          clampBehavior="none"
                          decimalScale={2}
                          value={l.suggestedDollars ?? ""}
                          onChange={(v) => setLine(i, { suggestedDollars: v === "" ? null : Number(v) || 0 })}
                          error={errors[`lines.${i}.suggestedValueCents`]}
                          w={140}
                        />
                      </Table.Td>
                      <Table.Td>
                        <ActionIcon variant="subtle" color="red" aria-label={`Remove ${l.name}`} onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</ActionIcon>
                      </Table.Td>
                    </Table.Tr>
                  ))}
                </Table.Tbody>
              </Table>
            )}
            {giftError && <Text size="sm" c="red" role="alert">{giftError}</Text>}
            <Group>
              <Button onClick={record} disabled={!ready} loading={saving}>Record gift</Button>
            </Group>
          </Stack>
        </Paper>
      )}
      {rows.error && <LoadError what="in-kind gifts" message={rows.error} onRetry={rows.reload} />}
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Date given</Table.Th>
            {showDonor && <Table.Th>Donor</Table.Th>}
            <Table.Th>Items</Table.Th>
            <Table.Th>Value</Table.Th>
            <Table.Th>Recorded</Table.Th>
            <Table.Th>Inventory</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {(rows.data ?? []).map((r) => (
            <Table.Tr key={r.id}>
              <Table.Td>{r.donationDate}</Table.Td>
              {showDonor && (
                <Table.Td>
                  {r.donorFirstName} {r.donorLastName}
                  {r.donorCompanyName ? ` (${r.donorCompanyName})` : ""}
                </Table.Td>
              )}
              <Table.Td>{r.lines.reduce((n, l) => n + l.quantity, 0)} across {r.lines.length} line{r.lines.length === 1 ? "" : "s"}</Table.Td>
              <Table.Td>
                {r.lines.every((l) => l.valueCents !== null)
                  ? formatCents(r.lines.reduce((n, l) => n + (l.valueCents ?? 0), 0))
                  : r.lines.some((l) => l.suggestedValueCents !== null)
                    ? `${formatCents(r.lines.reduce((n, l) => n + (l.suggestedValueCents ?? 0), 0))} suggested`
                    : "—"}
              </Table.Td>
              <Table.Td>{when(r.recordedAt)}{r.recordedByUsername ? ` by ${r.recordedByUsername}` : ""}</Table.Td>
              <Table.Td>
                {r.inventoryLoadedAt ? (
                  <Badge color="green" variant="light">Loaded</Badge>
                ) : canRecord && refused.has(r.id) ? (
                  <Button size="xs" variant="light" color="red" disabled>Can&apos;t be loaded: adjust stock by hand</Button>
                ) : canRecord ? (
                  <Button size="xs" variant="light" color="red" onClick={() => void retryLoad(r.id)}>
                    Retry load
                  </Button>
                ) : (
                  <Badge color="red" variant="light">Not loaded</Badge>
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Pager page={page} onChange={setPage} rows={rows.data} />
    </>
  );
}
