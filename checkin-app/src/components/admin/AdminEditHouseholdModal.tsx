"use client";

import { useId, useState } from "react";
import { useSession } from "next-auth/react";
import { useOrgTime } from "@/components/TimezoneProvider";
import { Alert, Button, Divider, Group, Loader, Modal, SimpleGrid, Stack, Switch, Text, TextInput } from "@mantine/core";
import { ConfirmButton, errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { useFreshRead } from "@/hooks/useFreshRead";
import { modals } from "@mantine/modals";
import { sharesHousehold } from "@/lib/conflictOfInterest";
import { pickAddress, type StructuredAddress } from "@/lib/address";
import { isValidPhone, PHONE_ERROR } from "@/lib/phone";
import { type AgeFacts, isKnownAdult } from "@/lib/programAge";
import { isValidEmail, EMAIL_ERROR } from "@/lib/emergencyContacts/identity";
import EmergencyContactNotice from "@/components/ui/EmergencyContactNotice";
import { householdLabel } from "@/lib/household/label";

// Per-household lead cap. Server enforces it atomically in
// lib/household/leads.ts (MAX_HOUSEHOLD_LEADS); hardcoded here — that module
// pulls in prisma and can't be imported into a client bundle. Mirrors the
// last-lead guard below, also hardcoded client-side.
const MAX_HOUSEHOLD_LEADS = 2;

export type AdminHousehold = {
  id: number;
  name: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  emergencyContactEmail: string | null;
  householdMembers?: Array<{ id: number; name: string | null; email: string | null; dateOfBirth?: string | null; isDeclaredAdult?: boolean; ageToCome?: AgeFacts["ageToCome"] }>;
  householdLeads?: Array<{ personId: number }>;
  orgMembership?: { status?: string; memberSince: string | null; isVolunteerFamily?: boolean } | null;
} & Partial<StructuredAddress>;

type FormState = {
  name: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postalCode: string;
  emergencyContactName: string;
  emergencyContactPhone: string;
  emergencyContactEmail: string;
  memberSince: string;
  isVolunteerFamily: boolean;
};

const EMPTY: FormState = { name: "", line1: "", line2: "", city: "", state: "", postalCode: "", emergencyContactName: "", emergencyContactPhone: "", emergencyContactEmail: "", memberSince: "", isVolunteerFamily: false };

function toForm(h: AdminHousehold): FormState {
  const a = pickAddress(h);
  return {
    name: h.name || "",
    line1: a.line1 ?? "", line2: a.line2 ?? "", city: a.city ?? "", state: a.state ?? "", postalCode: a.postalCode ?? "",
    emergencyContactName: h.emergencyContactName || "",
    emergencyContactPhone: h.emergencyContactPhone || "",
    emergencyContactEmail: h.emergencyContactEmail || "",
    // date-only slice of the membership's join date (ISO → YYYY-MM-DD)
    memberSince: h.orgMembership?.memberSince ? h.orgMembership.memberSince.slice(0, 10) : "",
    isVolunteerFamily: !!h.orgMembership?.isVolunteerFamily,
  };
}

/** Deep-compares flat string form state. Exported for unit test. */
export function isFormDirty(a: FormState, b: FormState): boolean {
  return JSON.stringify(a) !== JSON.stringify(b);
}

/**
 * Admin/board editor for a household's own info. Denser than the member-facing
 * `/my-household` editor and reachable from any admin surface that has a household id.
 *
 * An alert above the save button says the edit uses admin privileges and is audited.
 */
export function AdminEditHouseholdModal({
  householdId,
  opened,
  onClose,
  onSaved,
}: {
  householdId: number | null;
  opened: boolean;
  onClose: () => void;
  onSaved?: (household: AdminHousehold) => void;
}) {
  const today = useOrgTime().today();
  const me = useSession().data?.user;
  const leadsRefusalId = useId();
  const volunteerRefusalId = useId();
  const lastLeadId = useId();
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [initial, setInitial] = useState<FormState>(EMPTY);
  const [removingLead, setRemovingLead] = useState<number | null>(null);
  const [promotingLead, setPromotingLead] = useState<number | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ memberSince?: string }>({});

  const loadKey = opened && householdId != null ? householdId : null;
  const { data, error: loadError, reload } = useLoad<{ household: AdminHousehold | null }>(
    loadKey != null ? `/api/membership-ops/households?id=${loadKey}` : null,
  );
  const { fresh, retry } = useFreshRead(loadKey, reload);
  const household = data?.household ?? null;
  const displayName = household ? householdLabel(household) : "";
  const members = household?.householdMembers ?? [];
  const leadIds = (household?.householdLeads ?? []).map((l) => l.personId);
  const hasMembership = !!household?.orgMembership;
  // Mirrors the server's refusals; the disabled state is a convenience, not the gate.
  const ownHousehold = sharesHousehold(me?.householdId, household?.id);
  const leadsRefusal = ownHousehold && !me?.householdLead
    ? "You can't change your own household's leads — one of its leads, or someone outside your household, must."
    : null;
  const volunteerRefusal = household?.orgMembership?.status === "DENIED"
    ? "This household has been denied membership, so this can't change."
    : ownHousehold ? "You can't change this for your own household — someone outside your household must." : null;

  // Mirrors the age rule the server holds a new lead to.
  const isAdultMember = (m: NonNullable<AdminHousehold["householdMembers"]>[number]) =>
    isKnownAdult({ dateOfBirth: m.dateOfBirth ?? null, isDeclaredAdult: m.isDeclaredAdult, ageToCome: m.ageToCome }, today);

  // Each opening and each fresh read of the household resets the form to it.
  const [formFor, setFormFor] = useState<AdminHousehold | null>(null);
  if (!opened && formFor) setFormFor(null);
  if (opened && household && household !== formFor) {
    setFormFor(household);
    const loaded = toForm(household);
    setForm(loaded);
    setInitial(loaded);
  }

  const handleRemoveLead = async (personId: number): Promise<boolean> => {
    if (leadIds.length <= 1) return false; // last-lead guard also enforced server-side
    setRemovingLead(personId);
    try {
      await api(`/api/household/lead`, { method: "DELETE", body: JSON.stringify({ personId }) });
      showSuccess("Lead removed.");
      await reload();
      return true;
    } catch (e) {
      showError(errorMessage(e));
      return false;
    } finally {
      setRemovingLead(null);
    }
  };

  const handleMakeLead = async (personId: number) => {
    if (leadIds.length >= MAX_HOUSEHOLD_LEADS) return; // cap also enforced server-side
    setPromotingLead(personId);
    try {
      await api(`/api/household/lead`, { method: "POST", body: JSON.stringify({ personId }) });
      showSuccess("Lead added.");
      await reload();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setPromotingLead(null);
    }
  };

  const update = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));

  // Gate every dismiss path (X, backdrop, escape, Cancel) behind a discard
  // prompt when the form has unsaved edits. handleSave calls onClose directly
  // so a successful save never prompts.
  const requestClose = () => {
    if (!isFormDirty(form, initial)) {
      onClose();
      return;
    }
    modals.openConfirmModal({
      title: 'Discard unsaved changes?',
      children: <Text size="sm">You have unsaved changes. Close without saving?</Text>,
      labels: { confirm: 'Discard', cancel: 'Keep editing' },
      confirmProps: { color: 'red' },
      onConfirm: onClose,
    });
  };

  // The contact fields may stay blank, so only a non-empty malformed phone, or a malformed email the Board typed, is an error here; the server refuses a half-filled contact.
  const phoneInvalid = form.emergencyContactPhone.trim() !== "" && !isValidPhone(form.emergencyContactPhone);
  const emailInvalid = form.emergencyContactEmail.trim() !== "" && form.emergencyContactEmail !== initial.emergencyContactEmail && !isValidEmail(form.emergencyContactEmail);

  const handleSave = async () => {
    if (householdId == null || phoneInvalid || emailInvalid) return;
    setFieldErrors({});
    // Client-side date checks so a bad member-since highlights the field before
    // the server round-trip (server still re-checks as defense-in-depth).
    if (form.memberSince) {
      const t = new Date(`${form.memberSince}T00:00:00.000Z`).getTime();
      if (isNaN(t)) {
        setFieldErrors({ memberSince: "Invalid Treehouse Member since date" });
        return;
      }
      // Org didn't exist before this date, so no membership can predate it.
      if (t < Date.UTC(2023, 10, 1)) {
        setFieldErrors({ memberSince: "Treehouse Member since cannot be before Nov 1, 2023" });
        return;
      }
    }
    setSaving(true);
    try {
      const data = await api<{ household: AdminHousehold }>(`/api/membership-ops/households/${householdId}`, {
        method: "PATCH",
        // Membership fields are hidden without a membership; don't submit them
        // either, or the server rejects the whole edit as membership-less.
        body: JSON.stringify(hasMembership ? form : { ...form, memberSince: undefined, isVolunteerFamily: undefined }),
      });
      showSuccess("Household updated.");
      onSaved?.(data.household);
      onClose();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Modal
        opened={opened}
        onClose={requestClose}
        size="lg"
        title={<Text fw={600} size="lg">Edit Household Info{displayName ? ` — ${displayName}` : ""}</Text>}
      >
        {loadError ? (
          <LoadError what="this household" message={loadError} onRetry={retry} />
        ) : data === null || !fresh ? (
          <Group justify="center" py="xl">
            <Loader />
          </Group>
        ) : !household ? (
          <Text size="sm" c="dimmed">This household no longer exists.</Text>
        ) : (
          <Stack>
            <Text size="sm" c="dimmed">
              Admin view — edits apply to the whole household and are recorded in the audit log.
            </Text>
            <TextInput
              label="Household Name"
              value={form.name}
              onChange={(e) => update({ name: e.currentTarget.value })}
              placeholder="The Smith Family"
            />
            <TextInput
              label="Street Address"
              value={form.line1}
              onChange={(e) => update({ line1: e.currentTarget.value })}
              placeholder="123 Main St"
            />
            <TextInput
              label="Apt / Suite (optional)"
              value={form.line2}
              onChange={(e) => update({ line2: e.currentTarget.value })}
              placeholder="Apt 4B"
            />
            <SimpleGrid cols={{ base: 1, sm: 3 }}>
              <TextInput label="City" value={form.city} onChange={(e) => update({ city: e.currentTarget.value })} />
              <TextInput label="State" maxLength={2} value={form.state} onChange={(e) => update({ state: e.currentTarget.value })} placeholder="TX" />
              <TextInput label="ZIP" value={form.postalCode} onChange={(e) => update({ postalCode: e.currentTarget.value })} placeholder="78701" />
            </SimpleGrid>
            <EmergencyContactNotice />
            <SimpleGrid cols={{ base: 1, sm: 2 }}>
              <TextInput
                label="Emergency Contact Name"
                value={form.emergencyContactName}
                onChange={(e) => update({ emergencyContactName: e.currentTarget.value })}
                placeholder="Full Name"
              />
              <TextInput
                type="tel"
                label="Emergency Contact Phone"
                value={form.emergencyContactPhone}
                onChange={(e) => update({ emergencyContactPhone: e.currentTarget.value })}
                placeholder="(555) 555-5555"
                error={phoneInvalid ? PHONE_ERROR : undefined}
              />
              <TextInput
                type="email"
                label="Emergency Contact Email (optional)"
                value={form.emergencyContactEmail}
                onChange={(e) => update({ emergencyContactEmail: e.currentTarget.value })}
                placeholder="name@example.com"
                error={emailInvalid ? EMAIL_ERROR : undefined}
              />
            </SimpleGrid>
            {hasMembership ? (
              <>
                <TextInput
                  type="date"
                  label="Treehouse Member since"
                  description="Household's membership start date. Editing this is recorded in the audit log."
                  value={form.memberSince}
                  onChange={(e) => { update({ memberSince: e.currentTarget.value }); setFieldErrors({}); }}
                  error={fieldErrors.memberSince}
                />
                <Switch
                  label="Volunteer-only household"
                  description="Reduced-fee volunteer family (no youth enrolled). Editing this is recorded in the audit log."
                  checked={form.isVolunteerFamily}
                  disabled={volunteerRefusal !== null}
                  aria-describedby={volunteerRefusal ? volunteerRefusalId : undefined}
                  onChange={(e) => update({ isVolunteerFamily: e.currentTarget.checked })}
                />
                {volunteerRefusal && <Text id={volunteerRefusalId} size="xs" c="dimmed">{volunteerRefusal}</Text>}
              </>
            ) : (
              <Text size="sm" c="dimmed">This household isn&apos;t a Treehouse Member — no membership date.</Text>
            )}
            <Divider label="Household Leads" labelPosition="left" mt="sm" />
            <Stack gap="xs">
              {leadsRefusal && <Text id={leadsRefusalId} size="xs" c="dimmed">{leadsRefusal}</Text>}
              {leadIds.length === 0 && (
                <Text size="sm" c="dimmed">No leads on this household.</Text>
              )}
              {members
                .filter((m) => leadIds.includes(m.id))
                .map((m) => (
                  <Group key={m.id} justify="space-between" wrap="nowrap">
                    <div>
                      <Text size="sm">{m.name || `#${m.id}`}</Text>
                      {m.email && <Text size="xs" c="dimmed">{m.email}</Text>}
                    </div>
                    <span title={leadIds.length <= 1 ? "Can't remove the last lead" : undefined}>
                      <ConfirmButton
                        size="xs"
                        variant="light"
                        loading={removingLead === m.id}
                        disabled={leadsRefusal !== null || leadIds.length <= 1}
                        aria-describedby={leadsRefusal ? leadsRefusalId : leadIds.length <= 1 ? lastLeadId : undefined}
                        label="Remove lead"
                        title="Remove this lead?"
                        loss={
                          <>
                            <strong>{m.name || `#${m.id}`}</strong> stays in <strong>{displayName}</strong> but can no longer manage
                            it as a lead.{" "}
                            {isAdultMember(m) && household.orgMembership?.status !== "DENIED"
                              ? "You can make them a lead again here."
                              : "They can't be made a lead again as things stand: a lead must be known to be an adult, in a household that hasn't been denied membership."}
                          </>
                        }
                        onConfirm={() => handleRemoveLead(m.id)}
                      />
                    </span>
                  </Group>
                ))}
              {leadIds.length === 1 && (
                <Text id={lastLeadId} size="xs" c="dimmed">A household must keep at least one lead.</Text>
              )}

              {/* Promote a non-lead known adult; the server refuses anyone else. Cap of 2 hides the controls once full. */}
              {leadIds.length < MAX_HOUSEHOLD_LEADS && (() => {
                const promotable = members.filter((m) => !leadIds.includes(m.id) && isAdultMember(m));
                if (promotable.length === 0) return null;
                return (
                  <>
                    <Text size="xs" c="dimmed" mt="xs">Add another lead:</Text>
                    {promotable.map((m) => (
                      <Group key={m.id} justify="space-between" wrap="nowrap">
                        <div>
                          <Text size="sm">{m.name || `#${m.id}`}</Text>
                          {m.email && <Text size="xs" c="dimmed">{m.email}</Text>}
                        </div>
                        <Button
                          size="xs"
                          variant="light"
                          loading={promotingLead === m.id}
                          disabled={leadsRefusal !== null}
                          aria-describedby={leadsRefusal ? leadsRefusalId : undefined}
                          onClick={() => handleMakeLead(m.id)}
                        >
                          Make lead
                        </Button>
                      </Group>
                    ))}
                  </>
                );
              })()}
            </Stack>

            <Alert color="orange" mt="md">
              You&apos;re editing <strong>{displayName}</strong> as an admin. This uses your
              administrative privileges and is recorded in the audit log.
            </Alert>
            <Group justify="flex-end">
              <Button variant="default" onClick={requestClose} disabled={saving}>
                Cancel
              </Button>
              <Button color="orange" onClick={handleSave} loading={saving} disabled={phoneInvalid || emailInvalid}>
                Save Changes — As Admin
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </>
  );
}
