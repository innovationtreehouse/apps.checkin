"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { HttpError, SameNameWarning, showError, useViewer } from "@checkin/component-ui";
import {
  ActionIcon,
  Button,
  Checkbox,
  FileInput,
  Group,
  NumberInput,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { api, errorMessage, upload } from "../components/api";
import DonationFields, { donorInput, NO_DONATION } from "../components/DonationFields";
import { CURRENCY_CODE } from "../lib/schemas";
import { listWords, missingDetails } from "../lib/missingDetails";
import { MAX_LINE_DESCRIPTION, MAX_LINE_LABEL, MAX_RETAILER, textError } from "../lib/textLimits";

/** A number box's value: Mantine reports text it can't yet read as a finished number, like "0.", as a string. */
type BoxValue = number | string;

interface Line {
  description: string;
  quantity: BoxValue;
  unitPrice: BoxValue;
  partNumber: string;
  manufacturer: string;
  isDelayed: boolean;
}

interface Person {
  id: number;
  name: string;
}

const ACCEPT = "image/jpeg,image/png,image/gif,image/webp,application/pdf,text/plain";
const blankLine = (): Line => ({ description: "", quantity: 1, unitPrice: "", partNumber: "", manufacturer: "", isDelayed: false });

/** A number box's value as a number, or `blank` when it is empty, zero or not a number. */
const numberOr = (v: BoxValue, blank: number): number => Number(v) || blank;

/** People whose name contains the typed text, from the reimbursee options route. */
function useReimburseeSearch(q: string): Person[] {
  const [people, setPeople] = useState<Person[]>([]);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    let live = true;
    const t = setTimeout(() => {
      api<Person[]>(`/reimbursee-options?q=${encodeURIComponent(term)}`)
        .then((rows) => { if (live) setPeople(rows); })
        .catch(() => { if (live) setPeople([]); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  return people;
}

const SELF = "self";
const SELF_LABEL = "Me";

/**
 * /receipts/upload — a photo, PDF or text file, with the details typed or read automatically.
 * Asking for a reimbursement is offered to adults only; the service enforces the same rule. The
 * uploader names who is reimbursed, themselves unless they pick someone else. Finance, operations
 * or the board may instead add someone who is not on file, as a non-member adult. When someone on
 * file has that name, nothing is stored until they pick them or add the new person anyway.
 */
export default function UploadPage() {
  const router = useRouter();
  const user = useViewer();
  const isAdult = user?.ageBand === "adult";
  const addsPeople = !!(user?.isFinance || user?.isOperations || user?.isBoardMember);

  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"auto" | "manual">("auto");
  const [retailer, setRetailer] = useState("");
  const [receiptDate, setReceiptDate] = useState("");
  const [currency, setCurrency] = useState<string>(DEFAULT_CURRENCY);
  const [total, setTotal] = useState<BoxValue>("");
  const [tax, setTax] = useState<BoxValue>("");
  const [shipping, setShipping] = useState<BoxValue>("");
  const [tip, setTip] = useState<BoxValue>("");
  const [fee, setFee] = useState<BoxValue>("");
  const [discount, setDiscount] = useState<BoxValue>("");
  const [lines, setLines] = useState<Line[]>([blankLine()]);
  const [needsReimbursement, setNeedsReimbursement] = useState(false);
  const [reimbursee, setReimbursee] = useState<Person | null>(null);
  const [reimburseeSearch, setReimburseeSearch] = useState("");
  // Mantine fills the search box with the picked option's label; only other text is a typed query.
  const pickedLabel = reimbursee ? reimbursee.name : SELF_LABEL;
  const found = useReimburseeSearch(reimburseeSearch === pickedLabel ? "" : reimburseeSearch);
  const [newPerson, setNewPerson] = useState<{ name: string; isAdult: boolean } | null>(null);
  // The name just refused, with the server's words and the matches that can be picked; typing another name hides the warning.
  const [sameName, setSameName] = useState<{ name: string; message: string; people: Person[] } | null>(null);
  const [donation, setDonation] = useState(NO_DONATION);
  const [busy, setBusy] = useState(false);

  const isInKind = donation.isInKind;
  const donor = isInKind ? donorInput(donation) : null;
  const reimbursing = isAdult && !isInKind && needsReimbursement;
  const newPersonIncomplete = reimbursing && newPerson !== null && (!newPerson.name.trim() || !newPerson.isAdult);
  const currencyCode = currency.trim().toUpperCase() || DEFAULT_CURRENCY;
  const currencyError = mode === "manual" && !CURRENCY_CODE.test(currencyCode) ? "Use a 3-letter currency code, like USD" : null;

  // Each text is measured as it is sent and checked: the server trims the retailer but not a description.
  const retailerError = textError(retailer.trim(), MAX_RETAILER);
  const lineErrors = lines.map((l) => ({
    description: textError(l.description, MAX_LINE_DESCRIPTION),
    partNumber: textError(l.partNumber.trim(), MAX_LINE_LABEL),
    manufacturer: textError(l.manufacturer.trim(), MAX_LINE_LABEL),
  }));
  const tooLong = mode === "manual" && (!!retailerError || lineErrors.some((e) => Object.values(e).some(Boolean)));

  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function submit(acknowledgeSameName = false) {
    if (!file || currencyError || tooLong) return;
    const missing = mode === "manual" ? missingDetails({ retailer, receiptDate, receiptTotalCents: total === "" || Number.isNaN(Number(total)) ? null : Number(total) }) : [];
    if (missing.length > 0) {
      showError(`Fill in the ${listWords(missing)}.`, { title: "Receipt not uploaded" });
      return;
    }
    const data = {
      needsReimbursement: !isInKind && needsReimbursement,
      ...(reimbursing && newPerson ? { newReimbursee: { name: newPerson.name.trim(), isAdult: true, ...(acknowledgeSameName ? { acknowledgeSameName } : {}) } } : {}),
      ...(reimbursing && !newPerson && reimbursee ? { reimburseePersonId: reimbursee.id } : {}),
      isInKind,
      ...(donor ? { donor } : {}),
      ...(mode === "manual"
        ? {
            details: {
              retailer,
              receiptDate,
              currency: currencyCode,
              receiptTotal: String(numberOr(total, 0)),
              tax: String(numberOr(tax, 0)),
              shipping: String(numberOr(shipping, 0)),
              tip: String(numberOr(tip, 0)),
              fee: String(numberOr(fee, 0)),
              discount: String(numberOr(discount, 0)),
              lineItems: lines.map((l) => ({
                description: l.description,
                partNumber: l.partNumber.trim() || null,
                manufacturer: l.manufacturer.trim() || null,
                quantity: numberOr(l.quantity, 1),
                unitPrice: numberOr(l.unitPrice, 0),
                isDelayed: l.isDelayed,
              })),
            },
          }
        : {}),
    };
    const form = new FormData();
    form.append("file", file);
    form.append("data", JSON.stringify(data));
    setBusy(true);
    try {
      const receipt = await upload<{ id: string }>(form).catch(async (err: unknown) => {
        if (!(err instanceof HttpError && err.code === SAME_NAME_CODE && newPerson)) throw err;
        const name = newPerson.name.trim();
        setSameName({ name, message: err.message, people: await api<Person[]>(`/reimbursee-options?sameName=${encodeURIComponent(name)}`) });
        return null;
      });
      if (receipt) router.push(`/receipts/${receipt.id}`);
    } catch (err) {
      showError(errorMessage(err), { title: "Upload failed" });
    } finally {
      setBusy(false);
    }
  }

  function pickSameName(person: Person) {
    const self = person.id === user?.id;
    setNewPerson(null);
    setReimbursee(self ? null : person);
    setReimburseeSearch(self ? SELF_LABEL : person.name);
  }

  return (
    <>
      <Title order={3} mb="md">Upload a receipt</Title>
      <Paper withBorder p="md" maw={640}>
        <Stack>
          <FileInput label="Receipt file" description="Photo, PDF or text, up to 10 MB" accept={ACCEPT} value={file} onChange={setFile} required />
          <SegmentedControl
            value={mode}
            onChange={(v) => setMode(v === "manual" ? "manual" : "auto")}
            data={[{ value: "auto", label: "Read it for me" }, { value: "manual", label: "I'll type the details" }]}
          />
          {mode === "manual" && (
            <>
              <TextInput label="Retailer" error={retailerError} value={retailer} onChange={(e) => setRetailer(e.currentTarget.value)} required />
              <Group grow>
                <TextInput label="Date" type="date" value={receiptDate} onChange={(e) => setReceiptDate(e.currentTarget.value)} required />
                <TextInput label="Currency" description="3-letter code" maxLength={3} error={currencyError} value={currency} onChange={(e) => setCurrency(e.currentTarget.value)} />
              </Group>
              <Group grow>
                <NumberInput label="Total" prefix="$" decimalScale={2} min={0} value={total} onChange={setTotal} required />
                <NumberInput label="Tax" prefix="$" decimalScale={2} min={0} value={tax} onChange={setTax} />
                <NumberInput label="Shipping" prefix="$" decimalScale={2} min={0} value={shipping} onChange={setShipping} />
                <NumberInput label="Tip" prefix="$" decimalScale={2} min={0} value={tip} onChange={setTip} />
                <NumberInput label="Fee" description="Card surcharge, convenience or service fee" prefix="$" decimalScale={2} min={0} value={fee} onChange={setFee} />
                <NumberInput label="Discount" prefix="$" decimalScale={2} min={0} value={discount} onChange={setDiscount} />
              </Group>
              <Text fw={500} size="sm">Items</Text>
              {lines.map((l, i) => (
                <Stack key={i} gap={6}>
                  <Group align="end" wrap="nowrap">
                    <TextInput label={i === 0 ? "Description" : undefined} aria-label={`Item ${i + 1} description`} error={lineErrors[i].description} style={{ flex: 1 }} value={l.description} onChange={(e) => setLine(i, { description: e.currentTarget.value })} />
                    <NumberInput label={i === 0 ? "Qty" : undefined} aria-label={`Item ${i + 1} quantity`} w={80} min={0} value={l.quantity} onChange={(v) => setLine(i, { quantity: v })} />
                    <NumberInput label={i === 0 ? "Unit price" : undefined} aria-label={`Item ${i + 1} unit price`} w={120} prefix="$" decimalScale={2} min={0} value={l.unitPrice} onChange={(v) => setLine(i, { unitPrice: v })} />
                    <ActionIcon variant="subtle" color="red" aria-label={`Remove item ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</ActionIcon>
                  </Group>
                  <Group align="center" wrap="nowrap">
                    <TextInput size="xs" placeholder="Part # (optional)" aria-label={`Item ${i + 1} part number`} error={lineErrors[i].partNumber} style={{ flex: 1 }} value={l.partNumber} onChange={(e) => setLine(i, { partNumber: e.currentTarget.value })} />
                    <TextInput size="xs" placeholder="Manufacturer (optional)" aria-label={`Item ${i + 1} manufacturer`} error={lineErrors[i].manufacturer} style={{ flex: 1 }} value={l.manufacturer} onChange={(e) => setLine(i, { manufacturer: e.currentTarget.value })} />
                    <Checkbox size="xs" label="Backordered" aria-label={`Item ${i + 1} backordered`} checked={l.isDelayed} onChange={(e) => setLine(i, { isDelayed: e.currentTarget.checked })} />
                  </Group>
                </Stack>
              ))}
              <Button variant="light" size="xs" w="fit-content" onClick={() => setLines([...lines, blankLine()])}>Add item</Button>
            </>
          )}
          <DonationFields value={donation} onChange={setDonation} />
          {isAdult && !isInKind && (
            <Checkbox label="Someone needs to be reimbursed" checked={needsReimbursement} onChange={(e) => setNeedsReimbursement(e.currentTarget.checked)} />
          )}
          {reimbursing && !newPerson && (
            <Select
              label="Reimburse"
              description="Search by name if someone else paid"
              searchable
              searchValue={reimburseeSearch}
              onSearchChange={setReimburseeSearch}
              data={[
                { value: SELF, label: SELF_LABEL },
                ...[reimbursee, ...found]
                  .filter((p): p is Person => p !== null && p.id !== user?.id)
                  .filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i)
                  .map((p) => ({ value: String(p.id), label: p.name })),
              ]}
              value={reimbursee ? String(reimbursee.id) : SELF}
              onChange={(v) => setReimbursee(v === null || v === SELF ? null : (found.find((p) => String(p.id) === v) ?? reimbursee))}
              filter={({ options }) => options}
              allowDeselect={false}
              nothingFoundMessage="No matching people"
            />
          )}
          {reimbursing && addsPeople && (
            <Checkbox
              label="Not a Treehouse Member / not in the list"
              checked={newPerson !== null}
              onChange={(e) => setNewPerson(e.currentTarget.checked ? { name: "", isAdult: false } : null)}
            />
          )}
          {reimbursing && addsPeople && newPerson && (
            <>
              <TextInput
                label="Their full name"
                description="Adds them as someone who isn't a Treehouse Member"
                maxLength={200}
                value={newPerson.name}
                onChange={(e) => setNewPerson({ ...newPerson, name: e.currentTarget.value })}
                required
              />
              <Checkbox label="They are an adult (18 or over)" checked={newPerson.isAdult} onChange={(e) => setNewPerson({ ...newPerson, isAdult: e.currentTarget.checked })} />
              {!newPersonIncomplete && sameName?.name === newPerson.name.trim() && (
                <SameNameWarning message={sameName.message} people={sameName.people} onPick={pickSameName} onAddAnyway={() => void submit(true)} busy={busy} />
              )}
            </>
          )}
          <Button onClick={() => void submit()} loading={busy} disabled={!file || !!currencyError || tooLong || newPersonIncomplete || (isInKind && !donor)}>Upload</Button>
        </Stack>
      </Paper>
    </>
  );
}
