"use client";
import { useState } from "react";
import { Alert, Button, Checkbox, NumberInput, Paper, Stack, Title } from "@mantine/core";
import { send, useLoad, useRoles } from "../components/api";
import { OrgSettingsSchema } from "../lib/schemas";

interface Settings {
  taxExempt: boolean;
  requireFinanceReviewWithTax: boolean;
  enforceReceiptAgeLimit: boolean;
  receiptAgeLimitDays: number;
}

/** Unsaved changes. The age limit is held as typed, so a blank box is refused rather than ignored. */
type Edits = Partial<Omit<Settings, "receiptAgeLimitDays"> & { receiptAgeLimitDays: number | string }>;

const FLAGS = [
  { key: "taxExempt", label: "The organization is tax-exempt" },
  { key: "requireFinanceReviewWithTax", label: "Send receipts that charge tax to finance review" },
  { key: "enforceReceiptAgeLimit", label: "Send receipts older than the age limit to finance review" },
] as const;

/** /receipts/settings — tax-exempt and age-limit settings. FINANCE edits; BOARD reads. */
export default function ReceiptSettingsPage() {
  const { isFinance } = useRoles();
  const settings = useLoad<Settings>("/settings");
  const [edits, setEdits] = useState<Edits>({});
  const [ageError, setAgeError] = useState<string | null>(null);

  async function save() {
    // The checkboxes only ever hold true or false, so the age limit is the one setting this refuses.
    if (!OrgSettingsSchema.safeParse(edits).success) {
      setAgeError("Enter a whole number of days from 1 to 2,147,483,647");
      return;
    }
    if (await send("/settings", "PUT", edits, "Settings saved", "Couldn't save the settings")) {
      setEdits({});
      settings.reload();
    }
  }

  return (
    <>
      <Title order={3} mb="md">Receipt settings</Title>
      {settings.error && <Alert color="red" mb="md">{settings.error}</Alert>}
      <Paper withBorder p="md" maw={520}>
        <Stack>
          {FLAGS.map((f) => (
            <Checkbox
              key={f.key}
              label={f.label}
              disabled={!isFinance}
              checked={edits[f.key] ?? settings.data?.[f.key] ?? false}
              onChange={(e) => setEdits({ ...edits, [f.key]: e.currentTarget.checked })}
            />
          ))}
          <NumberInput
            label="Age limit (days)"
            min={1}
            allowDecimal={false}
            // Clamping would turn a typed 0 into 1 as the person leaves the box, and save a limit they did not type.
            clampBehavior="none"
            disabled={!isFinance}
            value={edits.receiptAgeLimitDays ?? settings.data?.receiptAgeLimitDays ?? ""}
            error={ageError}
            onChange={(v) => {
              setEdits({ ...edits, receiptAgeLimitDays: v });
              setAgeError(null);
            }}
          />
          {isFinance && <Button w="fit-content" onClick={() => void save()} disabled={Object.keys(edits).length === 0}>Save</Button>}
        </Stack>
      </Paper>
    </>
  );
}
