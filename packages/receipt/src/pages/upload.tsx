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
  Textarea,
  TextInput,
  Title,
} from "@mantine/core";
import { DEFAULT_CURRENCY } from "@checkin/receipt-types";
import { api, errorMessage, upload } from "../components/api";
import DonationFields, { donorInput, NO_DONATION } from "../components/DonationFields";
import { NOTE_PAYMENT_LABELS, REIMBURSED_PAYMENT_OPTIONS } from "../lib/note";
import { CURRENCY_CODE, MAX_NOTE_REASON } from "../lib/schemas";
import { listWords, missingDetails } from "../lib/missingDetails";

interface Line {
  description: string;
  quantity: number | "";
  unitPrice: number | "";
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
 * "I don't have a receipt" files a signed note in its place: the details are typed, there is no
 * file, and the receipt's own page is where its purchaser reads and signs it.
 */
export default function UploadPage() {
  const router = useRouter();
  const user = useViewer();
  const isAdult = user?.ageBand === "adult";
  const addsPeople = !!(user?.isFinance || user?.isOperations || user?.isBoardMember);

  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"auto" | "manual">("auto");
  const [noReceipt, setNoReceipt] = useState(false);
  const [noteReason, setNoteReason] = useState("");
  const [paidWith, setPaidWith] = useState<string | null>(null);
  const [retailer, setRetailer] = useState("");
  const [receiptDate, setReceiptDate] = useState("");
  const [currency, setCurrency] = useState(DEFAULT_CURRENCY);
  const [total, setTotal] = useState<number | "">("");
  const [tax, setTax] = useState<number | "">("");
  const [shipping, setShipping] = useState<number | "">("");
  const [tip, setTip] = useState<number | "">("");
  const [fee, setFee] = useState<number | "">("");
  const [discount, setDiscount] = useState<number | "">("");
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

  const typed = noReceipt || mode === "manual";
  const isInKind = !noReceipt && donation.isInKind;
  const donor = isInKind ? donorInput(donation) : null;
  const reimbursing = isAdult && !isInKind && needsReimbursement;
  const newPersonIncomplete = reimbursing && newPerson !== null && (!newPerson.name.trim() || !newPerson.isAdult);
  const currencyCode = currency.trim().toUpperCase() || DEFAULT_CURRENCY;
  const noteIncomplete = noReceipt && (!noteReason.trim() || (reimbursing && !paidWith));
  const currencyError = typed && !CURRENCY_CODE.test(currencyCode) ? "Use a 3-letter currency code, like USD" : null;

  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  async function submit(acknowledgeSameName = false) {
    if ((!file && !noReceipt) || currencyError) return;
    const missing = typed ? missingDetails({ retailer, receiptDate, receiptTotalCents: total === "" ? null : total }) : [];
    if (missing.length > 0) {
      showError(`Fill in the ${listWords(missing)}.`, { title: noReceipt ? "Note not saved" : "Receipt not uploaded" });
      return;
    }
    const data = {
      needsReimbursement: !isInKind && needsReimbursement,
      ...(reimbursing && newPerson ? { newReimbursee: { name: newPerson.name.trim(), isAdult: true, ...(acknowledgeSameName ? { acknowledgeSameName } : {}) } } : {}),
      ...(reimbursing && !newPerson && reimbursee ? { reimburseePersonId: reimbursee.id } : {}),
      isInKind,
      ...(donor ? { donor } : {}),
      ...(noReceipt ? { noteReason: noteReason.trim(), ...(reimbursing ? { notePaymentType: paidWith } : {}) } : {}),
      ...(typed
        ? {
            details: {
              retailer,
              receiptDate,
              currency: currencyCode,
              receiptTotal: String(total || 0),
              tax: String(tax || 0),
              shipping: String(shipping || 0),
              tip: String(tip || 0),
              fee: String(fee || 0),
              discount: String(discount || 0),
              lineItems: lines.map((l) => ({
                description: l.description,
                partNumber: l.partNumber.trim() || null,
                manufacturer: l.manufacturer.trim() || null,
                quantity: l.quantity || 1,
                unitPrice: l.unitPrice || 0,
                isDelayed: l.isDelayed,
              })),
            },
          }
        : {}),
    };
    const form = new FormData();
    if (file && !noReceipt) form.append("file", file);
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
      showError(errorMessage(err), { title: noReceipt ? "Note not saved" : "Upload failed" });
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
          <Checkbox
            label="I don't have a receipt"
            description="Write a note in its place. The person who made the purchase signs it on the next page. Don't upload a photo of a paper note."
            checked={noReceipt}
            onChange={(e) => setNoReceipt(e.currentTarget.checked)}
          />
          {!noReceipt && (
            <>
              <FileInput label="Receipt file" description="Photo, PDF or text, up to 10 MB" accept={ACCEPT} value={file} onChange={setFile} required />
              <SegmentedControl
                value={mode}
                onChange={(v) => setMode(v === "manual" ? "manual" : "auto")}
                data={[{ value: "auto", label: "Read it for me" }, { value: "manual", label: "I'll type the details" }]}
              />
            </>
          )}
          {typed && (
            <>
              <TextInput label="Retailer" value={retailer} onChange={(e) => setRetailer(e.currentTarget.value)} required />
              <Group grow>
                <TextInput label="Date" type="date" value={receiptDate} onChange={(e) => setReceiptDate(e.currentTarget.value)} required />
                <TextInput label="Currency" description="3-letter code" maxLength={3} error={currencyError} value={currency} onChange={(e) => setCurrency(e.currentTarget.value)} />
              </Group>
              <Group grow>
                <NumberInput label="Total" prefix="$" decimalScale={2} min={0} value={total} onChange={(v) => setTotal(typeof v === "number" ? v : "")} required />
                <NumberInput label="Tax" prefix="$" decimalScale={2} min={0} value={tax} onChange={(v) => setTax(typeof v === "number" ? v : "")} />
                <NumberInput label="Shipping" prefix="$" decimalScale={2} min={0} value={shipping} onChange={(v) => setShipping(typeof v === "number" ? v : "")} />
                <NumberInput label="Tip" prefix="$" decimalScale={2} min={0} value={tip} onChange={(v) => setTip(typeof v === "number" ? v : "")} />
                <NumberInput label="Fee" description="Card surcharge, convenience or service fee" prefix="$" decimalScale={2} min={0} value={fee} onChange={(v) => setFee(typeof v === "number" ? v : "")} />
                <NumberInput label="Discount" prefix="$" decimalScale={2} min={0} value={discount} onChange={(v) => setDiscount(typeof v === "number" ? v : "")} />
              </Group>
              <Text fw={500} size="sm">Items</Text>
              {lines.map((l, i) => (
                <Stack key={i} gap={6}>
                  <Group align="end" wrap="nowrap">
                    <TextInput label={i === 0 ? "Description" : undefined} aria-label={`Item ${i + 1} description`} style={{ flex: 1 }} value={l.description} onChange={(e) => setLine(i, { description: e.currentTarget.value })} />
                    <NumberInput label={i === 0 ? "Qty" : undefined} aria-label={`Item ${i + 1} quantity`} w={80} min={0} value={l.quantity} onChange={(v) => setLine(i, { quantity: typeof v === "number" ? v : "" })} />
                    <NumberInput label={i === 0 ? "Unit price" : undefined} aria-label={`Item ${i + 1} unit price`} w={120} prefix="$" decimalScale={2} min={0} value={l.unitPrice} onChange={(v) => setLine(i, { unitPrice: typeof v === "number" ? v : "" })} />
                    <ActionIcon variant="subtle" color="red" aria-label={`Remove item ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines(lines.filter((_, j) => j !== i))}>✕</ActionIcon>
                  </Group>
                  <Group align="center" wrap="nowrap">
                    <TextInput size="xs" placeholder="Part # (optional)" aria-label={`Item ${i + 1} part number`} maxLength={100} style={{ flex: 1 }} value={l.partNumber} onChange={(e) => setLine(i, { partNumber: e.currentTarget.value })} />
                    <TextInput size="xs" placeholder="Manufacturer (optional)" aria-label={`Item ${i + 1} manufacturer`} maxLength={100} style={{ flex: 1 }} value={l.manufacturer} onChange={(e) => setLine(i, { manufacturer: e.currentTarget.value })} />
                    <Checkbox size="xs" label="Backordered" aria-label={`Item ${i + 1} backordered`} checked={l.isDelayed} onChange={(e) => setLine(i, { isDelayed: e.currentTarget.checked })} />
                  </Group>
                </Stack>
              ))}
              <Button variant="light" size="xs" w="fit-content" onClick={() => setLines([...lines, blankLine()])}>Add item</Button>
            </>
          )}
          {noReceipt && (
            <Textarea
              label="Why is there no receipt?"
              description="Such as lost, or paid cash at a yard sale. Finance and the Board read this, and so does the person reimbursed."
              autosize
              maxLength={MAX_NOTE_REASON}
              value={noteReason}
              onChange={(e) => setNoteReason(e.currentTarget.value)}
              required
            />
          )}
          {!noReceipt && <DonationFields value={donation} onChange={setDonation} />}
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
          {noReceipt && (reimbursing ? (
            <>
              <Select label="How was it paid?" data={REIMBURSED_PAYMENT_OPTIONS} value={paidWith} onChange={setPaidWith} required />
              {(reimbursee || newPerson) && (
                <Text size="sm" c="dimmed">Only the person reimbursed can sign this note. It waits until they sign in and sign it.</Text>
              )}
            </>
          ) : (
            <Text size="sm">Paid with: {NOTE_PAYMENT_LABELS.org_card}</Text>
          ))}
          <Button onClick={() => void submit()} loading={busy} disabled={(!file && !noReceipt) || noteIncomplete || !!currencyError || newPersonIncomplete || (isInKind && !donor)}>
            {noReceipt ? "Continue" : "Upload"}
          </Button>
        </Stack>
      </Paper>
    </>
  );
}
