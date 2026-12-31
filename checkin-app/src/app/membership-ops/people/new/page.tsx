"use client";

import { useState, Suspense } from 'react';
import { useOrgTime } from "@/components/TimezoneProvider";
import { useSearchParams } from 'next/navigation';
import { useRequireRole } from '@/hooks/useRequireRole';
import { MEMBERSHIP_OPS_ADMIN_ROLES } from '@/lib/nav/sections/membershipOps';
import { AdminPageHeader } from '@/components/admin/AdminPageHeader';
import { EntityPicker } from '@/components/admin/EntityPicker';
import { isYouth } from '@/lib/time';
import type { AgeToCome } from '@/generated/prisma/client';
import { Button, Card, Checkbox, Container, Paper, Stack, Text, TextInput } from '@mantine/core';
import { SAME_NAME_CODE } from '@checkin/component-kit/sameName';
import { errorMessage, HttpError, LoadError, SameNameWarning, showError, showSuccess, showWarning } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { isValidEmail } from '@/lib/emergencyContacts/identity';
import { householdLabel } from "@/lib/household/label";
import { AGE_GROUP_CHOICES, AGE_GROUP_DESCRIPTION } from "../participants";
import { boardContactWarning, type BoardContactWarningFields } from "./boardContactWarning";

import { PageLoader } from "@/components/ui/PageLoader";
type HouseholdOption = {
  id: number;
  name: string;
  householdMembers: { id: number; name: string | null; email: string | null }[];
};

export default function NewParticipantPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <NewParticipantForm />
    </Suspense>
  );
}

function NewParticipantForm() {
  const today = useOrgTime().today();
  const { user: me, ready, loading: authLoading } = useRequireRole(MEMBERSHIP_OPS_ADMIN_ROLES);
  // Only the Board may record an age group while the exact age is owed; the route enforces it.
  const isBoard = !!me?.isBoardMember;
  const searchParams = useSearchParams();
  const queryHouseholdId = searchParams.get('householdId');

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [parentEmail, setParentEmail] = useState("");
  const [parentName, setParentName] = useState("");
  const [parentDob, setParentDob] = useState("");
  const [parentOver25, setParentOver25] = useState(false);
  const [parentAdultToCome, setParentAdultToCome] = useState(false);
  const [dob, setDob] = useState("");
  const [over25, setOver25] = useState(false);
  const [ageToCome, setAgeToCome] = useState<AgeToCome | null>(null);

  // Household selection state (the EntityPicker owns the transient query/results)
  const [householdId, setHouseholdId] = useState("");
  const [householdSearch, setHouseholdSearch] = useState("");

  const isYouthSelected = isYouth(dob, today) || ageToCome === 'CHILD';
  // The person joins either the chosen household or their parent's, never both.
  const usesParent = isYouthSelected && !!parentEmail && !householdId;

  const [saving, setSaving] = useState(false);
  // The server's words for a name already in the household, kept with what it was about; changing any of that hides the warning.
  const [sameName, setSameName] = useState<{ about: string; message: string } | null>(null);
  const about = JSON.stringify([name, householdId, usesParent && parentEmail]);
  const [fieldErrors, setFieldErrors] = useState<{ email?: string; parentEmail?: string }>({});

  const { data: linked, error: linkedError, reload: reloadLinked } = useLoad<{ household?: { id: number; name: string | null } }>(
    ready && queryHouseholdId ? `/api/membership-ops/households?id=${queryHouseholdId}` : null,
  );
  // The linked household fills an empty picker, including after each save, until staff clear it or give a parent's email.
  const [linkCleared, setLinkCleared] = useState(false);
  const linkedHousehold = linked?.household;
  if (linkedHousehold && householdId === "" && !linkCleared && !usesParent) {
    setHouseholdId(linkedHousehold.id.toString());
    setHouseholdSearch(householdLabel(linkedHousehold));
  }

  if (authLoading) {
    return <PageLoader />;
  }

  if (!ready) {
    return null;
  }

  const save = async (acknowledgeSameName: boolean) => {
    const invalid = {
      email: email && !isValidEmail(email) ? "Invalid email format" : undefined,
      parentEmail: usesParent && !isValidEmail(parentEmail) ? "Invalid parent email format" : undefined,
    };
    setFieldErrors(invalid);
    if (invalid.email || invalid.parentEmail) return;
    setSaving(true);
    setSameName(null);

    try {
      const data = await api<{ participant: { email: string | null }; warning: BoardContactWarningFields | null }>('/api/membership-ops/people', {
        method: 'POST',
        body: JSON.stringify({
          name,
          email: email || null,
          parentEmail: usesParent ? parentEmail : null,
          parentName: usesParent ? parentName : null,
          ...(usesParent && { parentDob: parentOver25 ? null : (parentDob || null), parentOver25, ...(parentAdultToCome && { parentAgeToCome: 'ADULT' }) }),
          dob: over25 ? null : (dob || null),
          over25,
          ...(ageToCome && { ageToCome }),
          householdId: householdId ? parseInt(householdId) : null,
          ...(acknowledgeSameName && { acknowledgeSameName }),
        })
      });

      showSuccess(`Participant ${name || data.participant.email || 'created'} successfully!`);
      if (data.warning) showWarning(`⚠️ ${boardContactWarning(data.warning)}`);
      setName("");
      setEmail("");
      setParentEmail("");
      setParentName("");
      setParentDob("");
      setParentOver25(false);
      setParentAdultToCome(false);
      setDob("");
      setOver25(false);
      setAgeToCome(null);
      setHouseholdId("");
      setHouseholdSearch("");
    } catch (err) {
      if (err instanceof HttpError && err.code === SAME_NAME_CODE) setSameName({ about, message: err.message });
      else if (err instanceof HttpError && err.fields.includes("email")) setFieldErrors({ email: errorMessage(err) });
      else if (err instanceof HttpError && err.fields.includes("parentEmail") && usesParent) setFieldErrors({ parentEmail: errorMessage(err) });
      else showError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const submitDisabled = saving || !name.trim() || (!dob && !over25 && !ageToCome) || (!householdId && !(isYouthSelected ? parentEmail : email)) || (usesParent && (!parentName.trim() || (!parentDob && !parentOver25 && !parentAdultToCome)));

  return (
    <Container size="md" pb="md">
      <Card withBorder radius="md" padding="lg">
        <AdminPageHeader
          title="Register New User"
          back={queryHouseholdId
            ? { href: '/membership-ops/households', label: '← Households' }
            : { href: '/membership-ops', label: '← Membership Ops' }}
          mb="md"
        />

        <Text c="dimmed" mb="lg">
          System Administrators can manually register a new participant into the database. When they
          log in via their Google email for the first time, their account will instantly link to
          this profile.
        </Text>


        <form onSubmit={(e) => { e.preventDefault(); void save(false); }}>
          <Stack>
            <TextInput
              label="Full Name"
              description="Printed on name badges exactly as typed — please double-check the spelling."
              value={name}
              onChange={(e) => setName(e.currentTarget.value)}
              placeholder="e.g. Jane Doe"
            />

            <Checkbox
              label="Individual is over 25"
              checked={over25}
              onChange={(e) => { setOver25(e.currentTarget.checked); if (e.currentTarget.checked) { setDob(""); setAgeToCome(null); } }}
            />

            {isBoard && AGE_GROUP_CHOICES.map(({ group, label }) => (
              <Checkbox
                key={group}
                label={label}
                description={AGE_GROUP_DESCRIPTION}
                checked={ageToCome === group}
                onChange={(e) => { setAgeToCome(e.currentTarget.checked ? group : null); if (e.currentTarget.checked) { setDob(""); setOver25(false); } }}
              />
            ))}

            {!over25 && !ageToCome && (
              <TextInput
                type="date"
                label="Date of Birth"
                description={isYouthSelected ? 'Student Detected' : undefined}
                value={dob}
                onChange={(e) => setDob(e.currentTarget.value)}
                maw={300}
              />
            )}

            <TextInput
              inputMode="email"
              label={`Participant Google Email ${isYouthSelected ? '(Optional for Students)' : ''}`}
              required={!isYouthSelected && !householdId}
              value={email}
              error={fieldErrors.email}
              onChange={(e) => { setEmail(e.currentTarget.value.trim()); setFieldErrors({}); }}
              placeholder="jane.doe@example.com"
            />

            {isYouthSelected && !householdId && (
              <Paper withBorder radius="md" p="md" bg="var(--mantine-color-grape-light)">
                <TextInput
                  inputMode="email"
                  label="Parent / Guardian Google Email"
                  description="Because the participant is under 18, a parent or guardian's email is required to associate their accounts — unless you assign them to an existing household below."
                  required
                  value={parentEmail}
                  error={fieldErrors.parentEmail}
                  onChange={(e) => { setParentEmail(e.currentTarget.value.trim()); setFieldErrors((fe) => ({ ...fe, parentEmail: undefined })); }}
                  placeholder="parent@example.com"
                />
                {parentEmail && (
                  <TextInput
                    label="Parent / Guardian Name"
                    description="Required in case this parent is not already in the system. Printed on name badges exactly as typed — please double-check the spelling."
                    required
                    value={parentName}
                    onChange={(e) => setParentName(e.currentTarget.value)}
                    placeholder="e.g. John Doe"
                    mt="sm"
                  />
                )}
                {parentEmail && (
                  <Checkbox
                    label="Parent / guardian is over 25"
                    checked={parentOver25}
                    onChange={(e) => { setParentOver25(e.currentTarget.checked); if (e.currentTarget.checked) { setParentDob(""); setParentAdultToCome(false); } }}
                    mt="sm"
                  />
                )}
                {parentEmail && isBoard && (
                  <Checkbox
                    label="Parent / guardian is an adult, exact age to come"
                    checked={parentAdultToCome}
                    onChange={(e) => { setParentAdultToCome(e.currentTarget.checked); if (e.currentTarget.checked) { setParentDob(""); setParentOver25(false); } }}
                    mt="sm"
                  />
                )}
                {parentEmail && !parentOver25 && !parentAdultToCome && (
                  <TextInput
                    type="date"
                    label="Parent / Guardian Date of Birth"
                    description="Required in case this parent is not already in the system."
                    value={parentDob}
                    onChange={(e) => setParentDob(e.currentTarget.value)}
                    mt="sm"
                    maw={300}
                  />
                )}
              </Paper>
            )}

            {/* Household Selector */}
            {usesParent ? (
              <Text size="sm">
                This person joins their parent or guardian&apos;s household. To choose a household instead, clear the parent&apos;s email.
              </Text>
            ) : (
              <Paper withBorder radius="md" p="md">
                {linkedError && <LoadError what="the linked household" message={linkedError} onRetry={reloadLinked} />}
                <EntityPicker<HouseholdOption>
                  label="Add to Existing Household (Optional)"
                  description="Search by household name or household member name/email. If left blank, a new household will be created automatically for adults."
                  placeholder="Search households..."
                  selectedId={householdId || null}
                  selectedLabel={householdSearch}
                  search={(q) => api<{ households?: HouseholdOption[] }>(`/api/membership-ops/households?q=${encodeURIComponent(q)}`)
                    .then((data) => data.households ?? [])}
                  getOptionLabel={(h) => householdLabel(h)}
                  getOptionDescription={(h) => h.householdMembers.map((p) => p.name || p.email || 'Unnamed').join(', ') || 'Empty'}
                  onSelect={(h) => { setHouseholdId(h.id.toString()); setHouseholdSearch(householdLabel(h)); setLinkCleared(false); }}
                  onClear={() => { setHouseholdId(""); setHouseholdSearch(""); setLinkCleared(true); }}
                />
                {householdId && (
                  <Text size="sm" mt="xs">
                    This person joins the household chosen here.{isYouthSelected && " To give a parent or guardian's email instead, clear it."}
                  </Text>
                )}
              </Paper>
            )}

            {sameName?.about === about && <SameNameWarning message={sameName.message} onAddAnyway={() => void save(true)} busy={saving} />}

            <Button type="submit" disabled={submitDisabled} loading={saving} mt="sm">
              Create Participant
            </Button>
          </Stack>
        </form>
      </Card>
    </Container>
  );
}
