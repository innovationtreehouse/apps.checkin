"use client";

import { useState } from "react";
import { Button, Card, Code, Group, Modal, NumberInput, Radio, Stack, Table, Text, Textarea, Title } from "@mantine/core";
import { errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { useOrgTime } from "@/components/TimezoneProvider";

type AgreementDocument = "MEMBERSHIP" | "KEY_VOLUNTEER";
type ResignTiming = "NEXT_RENEWAL" | "NOW";

/** One adopted version, as GET /api/settings/membership/agreement-versions returns it. */
export interface AgreementVersionRow {
  document: AgreementDocument;
  version: number;
  s3Key: string;
  sha256: string;
  byteSize: number;
  pageCount: number;
  minimumVersion: number;
  resignTiming: ResignTiming | null;
  note: string | null;
  adoptedAt: string | null;
}

/** One minimum change, as GET /api/settings/membership/agreement-minimum returns it. */
export interface AgreementMinimumChangeRow {
  document: AgreementDocument;
  minimumVersion: number;
  resignTiming: ResignTiming | null;
  note: string | null;
  changedAt: string;
}

interface MinimumChange {
  changed: boolean;
  previousMinimumVersion: number;
  requestsCancelled: number;
  agreementsOpened: number;
  change: AgreementMinimumChangeRow;
}

interface Adoption {
  adopted: boolean;
  previousMinimumVersion: number;
  requestsCancelled: number;
  agreementsOpened: number;
  version: AgreementVersionRow;
}

const LABEL: Record<AgreementDocument, string> = {
  MEMBERSHIP: "Membership agreement",
  KEY_VOLUNTEER: "Key Volunteer Agreement",
};

const KEY_PREFIX: Record<AgreementDocument, string> = {
  MEMBERSHIP: "agreements/membership",
  KEY_VOLUNTEER: "agreements/key-volunteer",
};

const HOW_IT_COUNTS: Record<AgreementDocument, string> = {
  MEMBERSHIP:
    "Households sign the current version every membership year. A signature counts at or above the minimum; " +
    "keep the minimum for a wording fix and raise it for a material change.",
  KEY_VOLUNTEER:
    "Key Volunteers sign this agreement once. A signature counts at or above the minimum; keep the minimum " +
    "for a wording fix, and raise it to ask every Key Volunteer below it to sign again.",
};

/** The minimum in force: the latest change if made at or after the current version's adoption, else that version's. */
export function effectiveMinimum(current: AgreementVersionRow, changes: AgreementMinimumChangeRow[]): number {
  const latest = changes[0];
  if (latest && (!current.adoptedAt || latest.changedAt >= current.adoptedAt)) return latest.minimumVersion;
  return current.minimumVersion;
}

/**
 * Membership settings: each agreement's adopted versions and minimum changes, and, for
 * the Board, adopting the next version or changing the minimum. A sysadmin places a
 * new PDF at its version key first.
 */
export function AgreementVersionCards({ canAdopt }: { canAdopt: boolean }) {
  const versions = useLoad<{ versions?: AgreementVersionRow[] }>("/api/settings/membership/agreement-versions");
  const minimums = useLoad<{ changes?: AgreementMinimumChangeRow[] }>("/api/settings/membership/agreement-minimum");
  const rows = versions.data?.versions ?? [];
  const changes = minimums.data?.changes ?? [];
  const reload = () => {
    versions.reload();
    minimums.reload();
  };
  return (
    <>
      {(["MEMBERSHIP", "KEY_VOLUNTEER"] as const).map((document) => (
        <Card key={document} withBorder radius="md" padding="lg">
          <Title order={3} mb="xs">{LABEL[document]}</Title>
          {versions.error ? (
            <LoadError what="the agreement versions" message={versions.error} onRetry={versions.reload} />
          ) : minimums.error ? (
            <LoadError what="the agreement minimum changes" message={minimums.error} onRetry={minimums.reload} />
          ) : versions.data && minimums.data ? (
            <AgreementVersionBody
              document={document}
              rows={rows.filter((r) => r.document === document).sort((a, b) => b.version - a.version)}
              changes={changes.filter((c) => c.document === document).sort((a, b) => b.changedAt.localeCompare(a.changedAt))}
              canAdopt={canAdopt}
              onChanged={reload}
            />
          ) : (
            <Text size="sm" c="dimmed">Loading…</Text>
          )}
        </Card>
      ))}
    </>
  );
}

function AgreementVersionBody({ document, rows, changes, canAdopt, onChanged }: {
  document: AgreementDocument;
  rows: AgreementVersionRow[];
  changes: AgreementMinimumChangeRow[];
  canAdopt: boolean;
  onChanged: () => void;
}) {
  const { formatDate } = useOrgTime();
  const [adopting, setAdopting] = useState(false);
  const [changingMinimum, setChangingMinimum] = useState(false);
  const current = rows[0];
  if (!current) {
    return (
      <Text size="sm" c="dimmed">
        No version has been adopted yet. The version in use is adopted by the setup script before the Board can adopt the next one.
      </Text>
    );
  }
  const minimum = effectiveMinimum(current, changes);
  return (
    <Stack gap="sm">
      <Text size="sm">
        Current version: <strong>{current.version}</strong> · Minimum that counts: <strong>{minimum}</strong>
      </Text>
      <Text size="sm" c="dimmed">{HOW_IT_COUNTS[document]}</Text>
      <Table withTableBorder fz="sm">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Version</Table.Th>
            <Table.Th>Minimum</Table.Th>
            <Table.Th>Adopted</Table.Th>
            <Table.Th>Note</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((r) => (
            <Table.Tr key={r.version}>
              <Table.Td>{r.version}</Table.Td>
              <Table.Td>{r.minimumVersion}{r.resignTiming === "NOW" ? " (re-sign now)" : ""}</Table.Td>
              <Table.Td>{r.adoptedAt ? formatDate(r.adoptedAt, { dateStyle: "medium" }) : ""}</Table.Td>
              <Table.Td>{r.note ?? ""}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      {changes.length > 0 && (
        <>
          <Text size="sm" fw={500}>Minimum changes without a new file</Text>
          <Table withTableBorder fz="sm">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Minimum</Table.Th>
                <Table.Th>Changed</Table.Th>
                <Table.Th>Note</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {changes.map((c) => (
                <Table.Tr key={c.changedAt}>
                  <Table.Td>{c.minimumVersion}{c.resignTiming === "NOW" ? " (re-sign now)" : ""}</Table.Td>
                  <Table.Td>{formatDate(c.changedAt, { dateStyle: "medium" })}</Table.Td>
                  <Table.Td>{c.note ?? ""}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </>
      )}
      {canAdopt && (
        <Group gap="sm">
          <Button variant="light" onClick={() => setAdopting(true)}>
            Adopt version {current.version + 1}
          </Button>
          <Button variant="default" onClick={() => setChangingMinimum(true)}>
            Raise minimum
          </Button>
        </Group>
      )}
      {adopting && (
        <AdoptModal
          document={document}
          current={current}
          minimum={minimum}
          onClose={() => setAdopting(false)}
          onAdopted={() => {
            setAdopting(false);
            onChanged();
          }}
        />
      )}
      {changingMinimum && (
        <MinimumModal
          document={document}
          current={current}
          minimum={minimum}
          onClose={() => setChangingMinimum(false)}
          onChanged={() => {
            setChangingMinimum(false);
            onChanged();
          }}
        />
      )}
    </Stack>
  );
}

function AdoptModal({ document, current, minimum, onClose, onAdopted }: {
  document: AgreementDocument;
  current: AgreementVersionRow;
  minimum: number;
  onClose: () => void;
  onAdopted: () => void;
}) {
  const next = current.version + 1;
  const [minimumVersion, setMinimumVersion] = useState<number>(minimum);
  const [resignTiming, setResignTiming] = useState<ResignTiming>("NEXT_RENEWAL");
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<AgreementVersionRow | null>(null);
  const [busy, setBusy] = useState(false);
  const raised = minimumVersion > minimum;
  const asksTiming = document === "MEMBERSHIP" && raised;

  const send = async (sha256: string | null) => {
    setBusy(true);
    try {
      const result = await api<Adoption>("/api/settings/membership/agreement-versions", {
        method: "POST",
        body: JSON.stringify({ document, minimumVersion, resignTiming: asksTiming ? resignTiming : null, note: note || null, sha256 }),
      });
      if (!result.adopted) {
        setPreview(result.version);
        return;
      }
      showSuccess(
        `${LABEL[document]} version ${result.version.version} adopted. ` +
          `${result.requestsCancelled} open request(s) cancelled, ${result.agreementsOpened} agreement(s) opened.`,
      );
      onAdopted();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // Any change to what is being adopted needs the file checked again.
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPreview(null);
  };

  return (
    <Modal opened onClose={onClose} title={`Adopt ${LABEL[document]} version ${next}`} size="lg">
      <Stack gap="sm">
        <Text size="sm">
          A sysadmin places the new PDF at <Code>{`${KEY_PREFIX[document]}/${next}.pdf`}</Code> in the agreement bucket first.
          Adopting fingerprints it, and the nightly check watches it from then on.
        </Text>
        <NumberInput
          label="Minimum version that counts"
          description={`Currently ${minimum}. Keep it for a wording fix; raise it for a material change.`}
          min={1}
          max={next}
          allowDecimal={false}
          value={minimumVersion}
          onChange={edit((v: string | number) => setMinimumVersion(typeof v === "number" ? v : Number(v) || minimum))}
        />
        {raised && (
          <Text size="sm" c="orange.8">
            Open signing requests below version {minimumVersion} are cancelled; the next &quot;Sign&quot; uses version {next}.
            {document === "KEY_VOLUNTEER" && " Every Key Volunteer without a signature at or above it is asked to sign."}
          </Text>
        )}
        {asksTiming && (
          <Radio.Group label="When do members re-sign?" value={resignTiming} onChange={edit((v: string) => setResignTiming(v as ResignTiming))}>
            <Stack gap="xs" mt="xs">
              <Radio value="NEXT_RENEWAL" label="At their next renewal" />
              <Radio
                value="NOW"
                label="Now"
                description="Households and adults below the minimum are asked to sign and listed on the compliance page. Nothing is blocked."
              />
            </Stack>
          </Radio.Group>
        )}
        <Textarea label="What changed" autosize minRows={2} maxLength={2000} value={note} onChange={(e) => edit(setNote)(e.currentTarget.value)} />
        {preview && (
          <Stack gap={4}>
            <Text size="sm">File checked at <Code>{preview.s3Key}</Code>:</Text>
            <Text size="sm">Fingerprint (SHA-256): <Code>{preview.sha256}</Code></Text>
            <Text size="sm">{preview.pageCount} page(s), {preview.byteSize.toLocaleString()} bytes</Text>
          </Stack>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose} disabled={busy}>Cancel</Button>
          {preview ? (
            <Button color="orange" loading={busy} onClick={() => send(preview.sha256)}>Adopt version {next}</Button>
          ) : (
            <Button loading={busy} onClick={() => send(null)}>Check the file</Button>
          )}
        </Group>
      </Stack>
    </Modal>
  );
}

function MinimumModal({ document, current, minimum, onClose, onChanged }: {
  document: AgreementDocument;
  current: AgreementVersionRow;
  minimum: number;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [minimumVersion, setMinimumVersion] = useState<number>(Math.min(minimum + 1, current.version));
  const [resignTiming, setResignTiming] = useState<ResignTiming>("NEXT_RENEWAL");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const raised = minimumVersion > minimum;
  const asksTiming = document === "MEMBERSHIP" && raised;

  const send = async () => {
    setBusy(true);
    try {
      const result = await api<MinimumChange>("/api/settings/membership/agreement-minimum", {
        method: "POST",
        body: JSON.stringify({ document, minimumVersion, resignTiming: asksTiming ? resignTiming : null, note: note || null }),
      });
      showSuccess(
        `${LABEL[document]} minimum is now ${result.change.minimumVersion}. ` +
          `${result.requestsCancelled} open request(s) cancelled, ${result.agreementsOpened} agreement(s) opened.`,
      );
      onChanged();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal opened onClose={onClose} title={`Change the ${LABEL[document]} minimum`} size="lg">
      <Stack gap="sm">
        <Text size="sm">
          Changes which signatures count without adopting a new file. The next &quot;Sign&quot; still uses version {current.version}.
        </Text>
        <NumberInput
          label="Minimum version that counts"
          description={`Currently ${minimum}; at most ${current.version}, the current version.`}
          min={1}
          max={current.version}
          allowDecimal={false}
          value={minimumVersion}
          onChange={(v: string | number) => setMinimumVersion(typeof v === "number" ? v : Number(v) || minimum)}
        />
        {raised && (
          <Text size="sm" c="orange.8">
            Open signing requests below version {minimumVersion} are cancelled.
            {document === "KEY_VOLUNTEER" && " Every Key Volunteer without a signature at or above it is asked to sign now."}
          </Text>
        )}
        {minimumVersion < minimum && (
          <Text size="sm" c="dimmed">Lowering the minimum opens and cancels nothing.</Text>
        )}
        {asksTiming && (
          <Radio.Group label="When do members re-sign?" value={resignTiming} onChange={(v: string) => setResignTiming(v as ResignTiming)}>
            <Stack gap="xs" mt="xs">
              <Radio value="NEXT_RENEWAL" label="At their next renewal" />
              <Radio
                value="NOW"
                label="Now"
                description="Households and adults below the minimum are asked to sign and listed on the compliance page. Nothing is blocked."
              />
            </Stack>
          </Radio.Group>
        )}
        <Textarea label="Why" autosize minRows={2} maxLength={2000} value={note} onChange={(e) => setNote(e.currentTarget.value)} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button color="orange" loading={busy} disabled={minimumVersion === minimum} onClick={send}>
            Set minimum to {minimumVersion}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
