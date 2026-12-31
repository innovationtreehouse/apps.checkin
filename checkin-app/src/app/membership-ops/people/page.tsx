"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Box, Button, Card, Checkbox, Group, Stack, Text, TextInput } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { SAME_NAME_CODE } from "@checkin/component-kit/sameName";
import { clearError, errorMessage, HttpError, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { AdminEditHouseholdModal } from "@/components/admin/AdminEditHouseholdModal";
import { PageLoader } from "@/components/ui/PageLoader";
import { useRequireRole } from "@/hooks/useRequireRole";
import { api, useLoad } from "@/lib/api";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { MEMBERSHIP_PEOPLE_ROLES } from "@/lib/nav/sections/membershipOps";
import { isValidPhone, PHONE_ERROR } from "@/lib/phone";
import { AddContactModal } from "./AddContactModal";
import { AssignHouseholdModal } from "./AssignHouseholdModal";
import { EditPersonModal } from "./EditPersonModal";
import { PeopleTable } from "./PeopleTable";
import { AgreementYearModal } from "@/components/membership/AgreementYearModal";
import type { EditForm, PersonRow, SortColumn } from "./participants";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

export default function AdminParticipantsIndex() {
  return (
    <Suspense fallback={<PageLoader />}>
      <PeopleDirectory />
    </Suspense>
  );
}

function PeopleDirectory() {
  const searchParams = useSearchParams();
  const [noAgeChecked, setNoAgeChecked] = useState(searchParams.get("filter") === "noAge");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<SortColumn>("id");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const router = useRouter();
  // Client-side mirror of the write-verb matrix (UX only — the endpoints are the
  // real guard). isSysAdminOrBoard = full read/write access (household assign, edit-details,
  // new person, roles). Operations gets the read-only directory
  // plus add-contact (canAddContact mirrors POST /api/membership-ops/contacts'
  // role gate: board + operations, sysadmin deliberately excluded there).
  const { user: me, ready } = useRequireRole(MEMBERSHIP_PEOPLE_ROLES);
  const isSysAdminOrBoard = hasAnyRole(me, SYSADMIN_OR_BOARD);
  const canAddContact = !!me?.isBoardMember || !!me?.isOperations;
  // The email decides who signs in as a person, so only the board changes it (with a reason).
  // Only the board records an age group too.
  const isBoard = !!me?.isBoardMember;

  // Operations never sees an age, so the filter is not theirs; the route refuses it too.
  const noAgeOnly = noAgeChecked && isSysAdminOrBoard;

  const [debouncedQuery] = useDebouncedValue(searchQuery, 250);
  const search = useLoad<{ people?: PersonRow[] }>(
    ready ? `/api/people/search?q=${encodeURIComponent(debouncedQuery)}${noAgeOnly ? "&filter=noAge" : ""}` : null,
    { keepPrevious: true },
  );
  // A contact added here shows first even when the search would not find it, unless the age filter is on.
  const [added, setAdded] = useState<PersonRow[]>([]);
  const found = search.data?.people ?? [];
  const results = noAgeOnly ? found : [
    ...added.map((a) => found.find((p) => p.id === a.id) ?? a),
    ...found.filter((p) => !added.some((a) => a.id === p.id)),
  ];

  const toggleSort = (col: SortColumn) => {
    if (sortBy === col) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir("asc");
    }
  };

  const [assignModalOpen, setAssignModalOpen] = useState(false);
  const [selectedParticipant, setSelectedParticipant] = useState<PersonRow | null>(null);
  const [householdId, setHouseholdId] = useState("");
  const [householdSearch, setHouseholdSearch] = useState("");
  const [assigning, setAssigning] = useState(false);
  const [showingNewHouseholdConfirm, setShowingNewHouseholdConfirm] = useState(false);

  // Edit Participant State
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingParticipant, setEditingParticipant] = useState<PersonRow | null>(null);
  const [editForm, setEditForm] = useState<EditForm>({ name: "", email: "", phone: "", isDeclaredAdult: false, ageToCome: null, emailChangeReason: "" });
  const [editAttempted, setEditAttempted] = useState(false);
  const editPhoneBad = editForm.phone !== "" && !isValidPhone(editForm.phone);
  // The route's isBadEmailChange rule: a blank or an unchanged stored address is not checked.
  const editEmail = editForm.email.trim().toLowerCase();
  const editEmailBad = editEmail !== "" && editEmail !== (editingParticipant?.email ?? "").trim().toLowerCase() && !isValidEmail(editEmail);
  const [openingAgreement, setOpeningAgreement] = useState(false);
  const [savingDetails, setSavingDetails] = useState(false);

  // Admin edit of household's own info (name, address, emergency contact)
  const [editHouseholdId, setEditHouseholdId] = useState<number | null>(null);

  // Add-contact modal state (board + operations — see canAddContact above).
  const [addContactOpen, setAddContactOpen] = useState(false);
  const [addContactName, setAddContactName] = useState("");
  const [addContactEmail, setAddContactEmail] = useState("");
  const [addContactDob, setAddContactDob] = useState("");
  const [addContactOver25, setAddContactOver25] = useState(false);
  const [addContactAdultToCome, setAddContactAdultToCome] = useState(false);
  const [addContactSaving, setAddContactSaving] = useState(false);
  // The name the server found on file, with its words; typing another name hides the warning.
  const [addContactSameName, setAddContactSameName] = useState<{ name: string; message: string } | null>(null);
  const [addContactFieldErrors, setAddContactFieldErrors] = useState<{ email?: string; dob?: string }>({});

  const closeAssign = () => {
    setAssignModalOpen(false);
    setSelectedParticipant(null);
    setHouseholdSearch("");
    setHouseholdId("");
    setShowingNewHouseholdConfirm(false);
  };

  const handleAssignHousehold = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedParticipant) return;

    // If pulling from an existing household into a NEW one, ask for confirmation
    if (selectedParticipant.household && !householdId && !showingNewHouseholdConfirm) {
      setShowingNewHouseholdConfirm(true);
      return;
    }

    setAssigning(true);
    clearError("assign-household");
    try {
      await api(`/api/membership-ops/people/${selectedParticipant.id}/household`, {
        method: 'POST',
        body: JSON.stringify({
          householdId: householdId ? parseInt(householdId) : undefined,
          createNew: !householdId
        })
      });
      closeAssign();
      showSuccess("Household assigned successfully!");
    } catch (e) {
      showError(errorMessage(e), { key: "assign-household" });
    } finally {
      setAssigning(false);
    }
  };

  const closeEdit = () => {
    setEditModalOpen(false);
    setEditingParticipant(null);
  };

  const handleEditParticipant = (e: React.FormEvent) => {
    e.preventDefault();
    saveParticipant();
  };

  const saveParticipant = async () => {
    if (!editingParticipant) return;
    setEditAttempted(true);
    if (editEmailBad || editPhoneBad) return;
    setSavingDetails(true);
    clearError("save-person");
    const { ageToCome, ...details } = editForm;
    const picksNewGroup = !!ageToCome && ageToCome !== editingParticipant.ageToCome;
    try {
      await api(`/api/membership-ops/people/${editingParticipant.id}`, {
        method: 'PUT',
        body: JSON.stringify({ ...details, ...(picksNewGroup && { ageToCome }) })
      });
      setEditModalOpen(false);
      setEditingParticipant(null);
      showSuccess("Person updated successfully!");
    } catch (e) {
      showError(errorMessage(e), { key: "save-person" });
    } finally {
      setSavingDetails(false);
    }
  };

  // The Board opens an individual agreement for any adult who isn't a household lead, for the year it picks.
  const [agreementYearOpened, setAgreementYearOpened] = useState(false);
  const openAgreement = async (year: number) => {
    setAgreementYearOpened(false);
    if (!editingParticipant) return;
    setOpeningAgreement(true);
    try {
      await api("/api/membership-audit/person-agreement", { method: "POST", body: JSON.stringify({ personId: editingParticipant.id, year }) });
      showSuccess("Individual agreement opened.");
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setOpeningAgreement(false);
    }
  };

  const closeAddContact = () => {
    setAddContactOpen(false);
    setAddContactName("");
    setAddContactEmail("");
    setAddContactDob("");
    setAddContactOver25(false);
    setAddContactAdultToCome(false);
    setAddContactSameName(null);
    setAddContactFieldErrors({});
  };

  const saveContact = async (acknowledgeSameName: boolean) => {
    if (!isValidEmail(addContactEmail)) {
      setAddContactFieldErrors({ email: "A valid email is required" });
      return;
    }
    setAddContactSaving(true);
    setAddContactSameName(null);
    setAddContactFieldErrors({});
    clearError("add-contact");
    try {
      const { participant } = await api<{ participant: PersonRow }>('/api/membership-ops/contacts', {
        method: 'POST',
        body: JSON.stringify({ name: addContactName, email: addContactEmail, dob: addContactOver25 ? null : addContactDob || null, over25: addContactOver25, ...(addContactAdultToCome && { ageToCome: "ADULT" }), ...(acknowledgeSameName && { acknowledgeSameName }) }),
      });
      setAdded((a) => [participant, ...a]);
      showSuccess("Contact added.");
      closeAddContact();
    } catch (e) {
      if (e instanceof HttpError && e.code === SAME_NAME_CODE) setAddContactSameName({ name: addContactName, message: e.message });
      else if (e instanceof HttpError && e.fields.includes("email")) setAddContactFieldErrors({ email: e.message });
      else if (e instanceof HttpError && e.fields.includes("dob")) setAddContactFieldErrors({ dob: e.message });
      else showError(errorMessage(e), { key: "add-contact" });
    } finally {
      setAddContactSaving(false);
    }
  };

  if (!ready) return null;

  return (
    <Stack maw={1000} mx="auto">
      <Group justify="space-between" align="flex-start" wrap="wrap">
        <div>
          <Text c="dimmed">Search and manage system people and households.</Text>
        </div>
        <Group>
          {isSysAdminOrBoard && <Button onClick={() => router.push('/membership-ops/people/new')}>+ New Person</Button>}
          {canAddContact && <Button variant="outline" onClick={() => setAddContactOpen(true)}>+ Add contact</Button>}
        </Group>
      </Group>

      <Card withBorder radius="md" padding="lg">
        <TextInput
          placeholder="Search by name, email, or ID..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.currentTarget.value)}
        />

        {isSysAdminOrBoard && (
          <Checkbox
            mt="sm"
            label="No age on file"
            description="People with neither a birth date nor the over-25 mark."
            checked={noAgeChecked}
            onChange={(e) => setNoAgeChecked(e.currentTarget.checked)}
          />
        )}

        <Box mt="lg">
          {search.error ? (
            <LoadError what="people" message={search.error} onRetry={search.reload} />
          ) : results.length > 0 ? (
            <PeopleTable
              results={results}
              sortBy={sortBy}
              sortDir={sortDir}
              onToggleSort={toggleSort}
              isSysAdminOrBoard={isSysAdminOrBoard}
              noAgeOnly={noAgeOnly}
              onEditHousehold={setEditHouseholdId}
              onAssign={(p) => { setSelectedParticipant(p); setAssignModalOpen(true); }}
              onDetails={(p) => {
                setEditingParticipant(p);
                setEditForm({ name: p.name || "", email: p.email || "", phone: p.phone || "", isDeclaredAdult: !!p.isDeclaredAdult, ageToCome: p.ageToCome ?? null, emailChangeReason: "" });
                setEditAttempted(false);
                setEditModalOpen(true);
              }}
            />
          ) : (searchQuery || noAgeOnly) && search.data && !search.loading ? (
            <Text ta="center" c="dimmed">No people found.</Text>
          ) : null}
        </Box>
      </Card>

      {/* Add contact modal (board + operations) — email-only create, POST /api/membership-ops/contacts */}
      <AddContactModal
        opened={addContactOpen}
        onClose={closeAddContact}
        onSubmit={(e) => { e.preventDefault(); void saveContact(false); }}
        sameName={addContactSameName?.name === addContactName ? addContactSameName.message : null}
        onAddAnyway={() => void saveContact(true)}
        name={addContactName}
        setName={setAddContactName}
        email={addContactEmail}
        setEmail={setAddContactEmail}
        dob={addContactDob}
        setDob={setAddContactDob}
        over25={addContactOver25}
        setOver25={setAddContactOver25}
        adultToCome={addContactAdultToCome}
        setAdultToCome={setAddContactAdultToCome}
        fieldErrors={addContactFieldErrors}
        setFieldErrors={setAddContactFieldErrors}
        saving={addContactSaving}
      />

      {/* Assign household modal */}
      <AssignHouseholdModal
        opened={assignModalOpen}
        onClose={closeAssign}
        participant={selectedParticipant}
        householdId={householdId}
        setHouseholdId={setHouseholdId}
        householdSearch={householdSearch}
        setHouseholdSearch={setHouseholdSearch}
        showingConfirm={showingNewHouseholdConfirm}
        setShowingConfirm={setShowingNewHouseholdConfirm}
        assigning={assigning}
        onSubmit={handleAssignHousehold}
      />

      {/* Edit participant modal */}
      <AgreementYearModal opened={agreementYearOpened} onClose={() => setAgreementYearOpened(false)} onConfirm={openAgreement} />
      <EditPersonModal
        opened={editModalOpen}
        onClose={closeEdit}
        person={editingParticipant}
        form={editForm}
        setForm={setEditForm}
        emailError={editAttempted && editEmailBad ? "Invalid email format" : undefined}
        phoneError={editAttempted && editPhoneBad ? PHONE_ERROR : undefined}
        isBoard={isBoard}
        isSysAdminOrBoard={isSysAdminOrBoard}
        saving={savingDetails}
        onSubmit={handleEditParticipant}
        openingAgreement={openingAgreement}
        onOpenAgreement={() => setAgreementYearOpened(true)}
        onEditHousehold={(hid) => {
          setEditModalOpen(false);
          setEditingParticipant(null);
          setEditHouseholdId(hid);
        }}
        onMoveHousehold={() => {
          setEditModalOpen(false);
          setSelectedParticipant(editingParticipant);
          setEditingParticipant(null);
          setAssignModalOpen(true);
        }}
      />

      {/* Admin edit of household's own info */}
      <AdminEditHouseholdModal
        householdId={editHouseholdId}
        opened={editHouseholdId !== null}
        onClose={() => setEditHouseholdId(null)}
      />
    </Stack>
  );
}
