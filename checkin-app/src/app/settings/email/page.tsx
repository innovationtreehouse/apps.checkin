"use client";

import { useMemo, useState } from "react";
import { Alert, Badge, Button, Card, Center, Checkbox, Loader, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { LengthCount } from "@/components/ui/LengthCount";
import { useUnsavedGuard, shallowEqual } from "@/components/UnsavedChangesProvider";
import { useRequireRole } from "@/hooks/useRequireRole";
import { useSeedForm } from "@/hooks/useSeedForm";
import { api, useLoad } from "@/lib/api";
import { SETTINGS_ADMIN_ROLES } from "@/lib/nav/sections/settings";
import { isValidEmailHeader, parseEmailHeaderList } from "@/lib/emailHeader";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { normalizeTaxIdNumber } from "@/lib/taxIdNumber";
import { DONOR_LETTER_ORG_NAME_MAX_LEN, normalizeDonorLetterOrgName } from "@/lib/donorLetterOrgName";
import { REGISTRY } from "@/lib/email-templates/registry";
import { EMAIL_TEXT_MAX_LEN } from "@/lib/email-templates/textLimit";

const ACK_MEMBERSHIP = REGISTRY["scholarship.ackMembership"];
const ACK_PROGRAM = REGISTRY["scholarship.ackProgram"];

interface Settings {
  emailFromAddress: string | null;
  emailReplyToAddress: string | null;
  financeAlertEmailAddress: string | null;
  boardEmailAddress: string | null;
  sysadminEmailAddress: string | null;
  bgReviewerEmailAddress: string | null;
  financeContactEmail: string | null;
  taxIdNumber: string | null;
  donorLetterOrgName: string | null;
  financeAlertEmailBouncedAt: string | null;
  boardEmailBouncedAt: string | null;
  sysadminEmailBouncedAt: string | null;
  bgReviewerEmailBouncedAt: string | null;
}

interface TemplateRow {
  key: string;
  subject: string;
  body: string;
}

/** A saved part of a template row, or "" when the row is missing or the part is blank. */
function savedPart(rows: TemplateRow[], key: string, part: "subject" | "body"): string {
  const value = rows.find((row) => row.key === key)?.[part] ?? "";
  return value.trim() ? value : "";
}

const HEADER_ERROR = 'Enter an email address or "Name <addr@domain>".';
const ADDRESS_ERROR = "Enter one email address.";
const REPLY_TO_ERROR = 'Enter one or more comma-separated addresses, each an email address or "Name <addr@domain>".';

type FieldErrors = { from?: string; replyTo?: string; financeAlert?: string; boardAddress?: string; sysadminList?: string; bgReviewerList?: string; financeContact?: string; taxId?: string };

const MUST_BE_SET = "Must be set.";

/**
 * A label with a "Not set" pill while the saved value is empty. While the mail provider reports a
 * list's address bounced, a "Bounced" pill and a control to confirm the address is fixed.
 */
function labelWithPill(text: string, saved: string | undefined, bounce?: { at: string | null; onSendAgain: () => void }) {
  return (
    <>
      {text}
      {!saved && <Badge ml="xs" size="sm" color="red" variant="light">Not set</Badge>}
      {saved && bounce?.at && (
        <>
          <Badge ml="xs" size="sm" color="red" variant="light">Bounced</Badge>
          <Button ml="xs" size="compact-xs" variant="light" type="button" onClick={bounce.onSendAgain}>Address is fixed, send again</Button>
        </>
      )}
    </>
  );
}

export default function EmailSettingsPage() {
  // The sender identity is editable by board + sysadmin (same as the /settings layout
  // admits). Gate the page client-side and redirect anyone else, rather than letting them
  // load the form and only discover the 403 on save.
  const { authorized, ready, loading: authLoading } = useRequireRole(SETTINGS_ADMIN_ROLES);

  const [emailFrom, setEmailFrom] = useState("");
  const [emailReplyTo, setEmailReplyTo] = useState("");
  const [financeAlert, setFinanceAlert] = useState("");
  const [boardAddress, setBoardAddress] = useState("");
  const [sysadminList, setSysadminList] = useState("");
  const [bgReviewerList, setBgReviewerList] = useState("");
  const [financeContact, setFinanceContact] = useState("");
  const [taxId, setTaxId] = useState("");
  const [orgName, setOrgName] = useState("");
  const [ackSubject, setAckSubject] = useState("");
  const [ackMembershipBody, setAckMembershipBody] = useState("");
  const [ackProgramBody, setAckProgramBody] = useState("");
  // Once an identity exists, editing From/Reply-To is high-stakes (a wrong From on an
  // unverified domain bounces all mail; a wrong Reply-To misroutes replies) — lock those
  // two behind an explicit unlock, mirroring the membership-year boundary. First-time set is free.
  const [unlocked, setUnlocked] = useState(false);

  const [initial, setInitial] = useState<Record<string, string> | null>(null);
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  const { data: settingsData, error: settingsError, reload: reloadSettings } = useLoad<{ settings: Settings }>(ready ? "/api/settings/email" : null);
  const { data: templatesData, error: templatesError, reload: reloadTemplates } = useLoad<{ templates: TemplateRow[] }>(ready ? "/api/settings/templates" : null);
  const { data: registryOrg } = useLoad<{ org?: { name: string } }>(ready ? "/api/settings/email/org-name" : null);
  const registryName = registryOrg?.org?.name;
  const data = useMemo(
    () => (settingsData && templatesData ? { settings: settingsData.settings, templates: templatesData.templates } : null),
    [settingsData, templatesData],
  );
  const error = settingsError ?? templatesError;
  const reload = () => Promise.all([reloadSettings(), reloadTemplates()]);

  const wasSet = !!(initial?.emailFrom || initial?.emailReplyTo);
  const locked = wasSet && !unlocked;

  const save = async () => {
    // Belt-and-suspenders: the page is role-gated and the route re-checks, but never fire
    // a mutation the user isn't allowed to make.
    if (!authorized) { showError("You do not have permission to change these settings."); return; }
    // Validate client-side with the same rule the route enforces (imported, not
    // duplicated) so a typo is caught inline instead of surfacing as a raw API error.
    const from = emailFrom.trim();
    const replyTo = emailReplyTo.trim();
    const finance = financeAlert.trim();
    const board = boardAddress.trim();
    const sysadmins = sysadminList.trim();
    const reviewers = bgReviewerList.trim();
    const contact = financeContact.trim();
    const ein = taxId.trim();
    const fe: FieldErrors = {};
    if (!locked && from && !isValidEmailHeader(from)) fe.from = HEADER_ERROR;
    if (!locked && replyTo && !parseEmailHeaderList(replyTo)) fe.replyTo = REPLY_TO_ERROR;
    if (finance && !isValidEmail(finance)) fe.financeAlert = ADDRESS_ERROR;
    if (board && !isValidEmail(board)) fe.boardAddress = ADDRESS_ERROR;
    if (sysadmins && !isValidEmail(sysadmins)) fe.sysadminList = ADDRESS_ERROR;
    if (reviewers && !isValidEmail(reviewers)) fe.bgReviewerList = ADDRESS_ERROR;
    if (contact && !isValidEmail(contact)) fe.financeContact = ADDRESS_ERROR;
    if (ein && !normalizeTaxIdNumber(ein)) fe.taxId = "Enter nine digits, as NN-NNNNNNN.";
    if (Object.keys(fe).length > 0) { setFieldErrors(fe); return; }
    setFieldErrors({});
    setSaving(true);
    // A locked save leaves the sender alone: the route skips absent fields.
    const sender = locked ? {} : { emailFromAddress: from || null, emailReplyToAddress: replyTo || null };
    const saved = locked && initial ? { ...current, emailFrom: initial.emailFrom, emailReplyTo: initial.emailReplyTo } : current;
    try {
      await api("/api/settings/email", {
        method: "PUT",
        body: JSON.stringify({
          ...sender,
          financeAlertEmailAddress: finance || null,
          boardEmailAddress: board || null,
          sysadminEmailAddress: sysadmins || null,
          bgReviewerEmailAddress: reviewers || null,
          financeContactEmail: contact || null,
          taxIdNumber: ein || null,
          donorLetterOrgName: normalizeDonorLetterOrgName(orgName),
          scholarshipAckSubject: ackSubject.trim() || null,
          scholarshipAckMembershipBody: ackMembershipBody.trim() || null,
          scholarshipAckProgramBody: ackProgramBody.trim() || null,
        }),
      });
      showSuccess("Email settings saved.");
      setUnlocked(false);
      setEmailFrom(saved.emailFrom);
      setEmailReplyTo(saved.emailReplyTo);
      setInitial(saved);
      void reloadSettings();
    } catch (e) { showError(errorMessage(e)); }
    finally { setSaving(false); }
  };

  /** Clears a list's bounced mark once a person confirms its saved address is fixed. */
  const sendAgain = (field: string) => async () => {
    try {
      await api("/api/settings/email", { method: "PUT", body: JSON.stringify({ sendAgain: [field] }) });
      showSuccess("New emails to this list will be sent. Emails already stuck stay on the Problems list until someone presses Retry there.");
      void reloadSettings();
    } catch (e) { showError(errorMessage(e)); }
  };

  const current = { emailFrom, emailReplyTo, financeAlert, boardAddress, sysadminList, bgReviewerList, financeContact, taxId, orgName, ackSubject, ackMembershipBody, ackProgramBody };
  const isDirty = !!initial && !shallowEqual(initial, current);
  useUnsavedGuard(isDirty);
  useSeedForm(data, isDirty, ({ settings, templates }) => {
    const snap = {
      emailFrom: settings.emailFromAddress ?? "",
      emailReplyTo: settings.emailReplyToAddress ?? "",
      financeAlert: settings.financeAlertEmailAddress ?? "",
      boardAddress: settings.boardEmailAddress ?? "",
      sysadminList: settings.sysadminEmailAddress ?? "",
      bgReviewerList: settings.bgReviewerEmailAddress ?? "",
      financeContact: settings.financeContactEmail ?? "",
      taxId: settings.taxIdNumber ?? "",
      orgName: settings.donorLetterOrgName ?? "",
      ackSubject: savedPart(templates, "scholarship.ackMembership", "subject"),
      ackMembershipBody: savedPart(templates, "scholarship.ackMembership", "body"),
      ackProgramBody: savedPart(templates, "scholarship.ackProgram", "body"),
    };
    setEmailFrom(snap.emailFrom);
    setEmailReplyTo(snap.emailReplyTo);
    setFinanceAlert(snap.financeAlert);
    setBoardAddress(snap.boardAddress);
    setSysadminList(snap.sysadminList);
    setBgReviewerList(snap.bgReviewerList);
    setFinanceContact(snap.financeContact);
    setTaxId(snap.taxId);
    setOrgName(snap.orgName);
    setAckSubject(snap.ackSubject);
    setAckMembershipBody(snap.ackMembershipBody);
    setAckProgramBody(snap.ackProgramBody);
    setInitial(snap);
  });

  if (authLoading) return <Center mih="60vh"><Loader /></Center>;
  if (!ready) return null; // redirect to / is in flight

  return (
    <Stack>
      {error && <LoadError what="the email settings" message={error} onRetry={reload} />}

      {!data ? (
        !error && <Center py="xl"><Loader /></Center>
      ) : (
        <Card withBorder radius="md" padding="lg">
          <Title order={3} mb="xs">Email sender identity</Title>
          <Text size="sm" c="dimmed" mb="md">
            Controls the sender on <strong>every</strong> outbound email (check-in receipts, membership
            notices, board alerts). Leave blank to use the sender configured in the environment —
            with neither set, outbound email is disabled.
          </Text>

          <Alert color={wasSet ? "yellow" : "blue"} variant="light" mb="md">
            {wasSet ? (
              <Text size="sm">
                ⚠️ The <strong>From</strong> address must be on a domain verified in Resend or all mail
                bounces. Changing these affects every outbound email — only edit if you are sure.
              </Text>
            ) : (
              <Text size="sm">
                The <strong>From</strong> address must be on a domain verified in Resend.{" "}
                <strong>Reply-To</strong> can be one or more addresses, comma-separated (e.g. real board
                inboxes) so replies to a no-reply sender reach someone.
              </Text>
            )}
          </Alert>

          {wasSet && (
            <Checkbox
              mb="md"
              checked={unlocked}
              onChange={(e) => setUnlocked(e.currentTarget.checked)}
              label="I understand — let me edit the sender addresses"
            />
          )}

          <Stack gap="md">
            <TextInput
              label="From address"
              description={'Bare address or "Name <addr@domain>". Blank = the environment sender.'}
              placeholder="Example Org <noreply@updates.example.com>"
              w={440}
              value={emailFrom}
              error={fieldErrors.from}
              onChange={(e) => { setEmailFrom(e.currentTarget.value); setFieldErrors((f) => ({ ...f, from: undefined })); }}
              disabled={locked}
            />
            <TextInput
              label="Reply-To address"
              description="Where replies go. Comma-separated for multiple addresses. Blank = the environment Reply-To, or the From address if there is none."
              placeholder="info@example.com, ops@example.com"
              w={440}
              value={emailReplyTo}
              error={fieldErrors.replyTo}
              onChange={(e) => { setEmailReplyTo(e.currentTarget.value); setFieldErrors((f) => ({ ...f, replyTo: undefined })); }}
              disabled={locked}
            />
          </Stack>

          <Title order={4} mt="xl" mb="xs">Recipients and message text</Title>
          <Stack gap="md">
            <TextInput
              label={labelWithPill("Finance alert address", initial?.financeAlert, { at: data.settings.financeAlertEmailBouncedAt, onSendAgain: sendAgain("financeAlertEmailAddress") })}
              description={`Finance's group address, for finance and QuickBooks alerts and scholarship and payment-plan requests. ${MUST_BE_SET}`}
              placeholder="finance-alerts@example.com"
              w={440}
              value={financeAlert}
              error={fieldErrors.financeAlert}
              onChange={(e) => { setFinanceAlert(e.currentTarget.value); setFieldErrors((f) => ({ ...f, financeAlert: undefined })); }}
            />
            <TextInput
              label={labelWithPill("Board address", initial?.boardAddress, { at: data.settings.boardEmailBouncedAt, onSendAgain: sendAgain("boardEmailAddress") })}
              description={`The Board's group address, for Board alerts and digests. ${MUST_BE_SET}`}
              placeholder="board@example.com"
              w={440}
              value={boardAddress}
              error={fieldErrors.boardAddress}
              onChange={(e) => { setBoardAddress(e.currentTarget.value); setFieldErrors((f) => ({ ...f, boardAddress: undefined })); }}
            />
            <TextInput
              label={labelWithPill("Sysadmin list", initial?.sysadminList, { at: data.settings.sysadminEmailBouncedAt, onSendAgain: sendAgain("sysadminEmailAddress") })}
              description={`The sysadmins' group address, for the daily Problems email, Shopify failures and lifecycle drift. ${MUST_BE_SET}`}
              placeholder="sysadmins@example.com"
              w={440}
              value={sysadminList}
              error={fieldErrors.sysadminList}
              onChange={(e) => { setSysadminList(e.currentTarget.value); setFieldErrors((f) => ({ ...f, sysadminList: undefined })); }}
            />
            <TextInput
              label={labelWithPill("Background-check reviewer list", initial?.bgReviewerList, { at: data.settings.bgReviewerEmailBouncedAt, onSendAgain: sendAgain("bgReviewerEmailAddress") })}
              description={`The background-check reviewers' group address, for applications awaiting review. ${MUST_BE_SET}`}
              placeholder="bg-reviewers@example.com"
              w={440}
              value={bgReviewerList}
              error={fieldErrors.bgReviewerList}
              onChange={(e) => { setBgReviewerList(e.currentTarget.value); setFieldErrors((f) => ({ ...f, bgReviewerList: undefined })); }}
            />
            <TextInput
              label={labelWithPill("Finance contact address", initial?.financeContact)}
              description={`The address Treehouse Members see for finance questions. ${MUST_BE_SET}`}
              placeholder="finance@example.com"
              w={440}
              value={financeContact}
              error={fieldErrors.financeContact}
              onChange={(e) => { setFinanceContact(e.currentTarget.value); setFieldErrors((f) => ({ ...f, financeContact: undefined })); }}
            />
            <TextInput
              label={labelWithPill("Org's EIN", initial?.taxId)}
              description={`The Employer Identification Number stated in the thank-you letter for a gift of goods. No letter is sent until it is set. ${MUST_BE_SET}`}
              placeholder="12-3456789"
              w={440}
              value={taxId}
              error={fieldErrors.taxId}
              onChange={(e) => { setTaxId(e.currentTarget.value); setFieldErrors((f) => ({ ...f, taxId: undefined })); }}
            />
            <TextInput
              label="Organization name"
              description={`The name donors see in the thank-you letter for a gift of goods, and buyers see on program items in the store. Store items change on the next daily run. Blank = ${registryName ? `"${registryName}"` : "the organization's registered name in this app"}.`}
              placeholder={registryName}
              maxLength={DONOR_LETTER_ORG_NAME_MAX_LEN}
              w={440}
              value={orgName}
              onChange={(e) => setOrgName(e.currentTarget.value)}
            />
            <TextInput
              label="Scholarship ACK subject"
              description={'Subject line for the applicant\'s request-received email. Blank = default shown below.'}
              placeholder={ACK_MEMBERSHIP.defaultSubject}
              maxLength={EMAIL_TEXT_MAX_LEN}
              w={440}
              value={ackSubject}
              onChange={(e) => setAckSubject(e.currentTarget.value)}
            />
            <div>
              <Textarea
                label="Scholarship ACK body — membership fee request"
                description="Plain text (blank lines separate paragraphs) — not HTML. Blank = default shown below."
                placeholder={ACK_MEMBERSHIP.defaultBody}
                maxLength={EMAIL_TEXT_MAX_LEN}
                minRows={3}
                autosize
                value={ackMembershipBody}
                onChange={(e) => setAckMembershipBody(e.currentTarget.value)}
              />
              <LengthCount value={ackMembershipBody} max={EMAIL_TEXT_MAX_LEN} />
            </div>
            <div>
              <Textarea
                label="Scholarship ACK body — program request"
                description={'Plain text (blank lines separate paragraphs) — not HTML. "{{programName}}" is replaced with the program\'s name. Blank = default shown below.'}
                placeholder={ACK_PROGRAM.defaultBody}
                maxLength={EMAIL_TEXT_MAX_LEN}
                minRows={3}
                autosize
                value={ackProgramBody}
                onChange={(e) => setAckProgramBody(e.currentTarget.value)}
              />
              <LengthCount value={ackProgramBody} max={EMAIL_TEXT_MAX_LEN} />
            </div>
          </Stack>

          <Button mt="lg" disabled={saving} loading={saving} onClick={save} style={{ alignSelf: "flex-start" }}>
            Save settings
          </Button>
        </Card>
      )}
    </Stack>
  );
}
