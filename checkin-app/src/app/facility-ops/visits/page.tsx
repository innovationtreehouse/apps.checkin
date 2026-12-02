"use client";

import { useState, useMemo, useRef } from 'react';
import { Center, Loader, Stack } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useRequireRole } from '@/hooks/useRequireRole';
import { FACILITY_RECORD_ROLES } from '@/lib/nav/sections/facilityOps';
import { errorMessage, LoadError, showError, showSuccess } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { toDatetimeLocal, fromDatetimeLocal } from '@/lib/time';
import { useOrgTime } from '@/components/TimezoneProvider';
import { AddVisitModal } from './AddVisitModal';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { ConfirmEditModal } from './ConfirmEditModal';
import { VisitsTable } from './VisitsTable';
import { VisitsToolbar } from './VisitsToolbar';
import { departureError } from '@/lib/visitTimes';
import { sortValue, type AddErrors, type RemovedAnswer, type SortKey, type SortState, type Visit } from './visits';

import { PageLoader } from "@/components/ui/PageLoader";

export default function AdminVisitsPage() {
  const { formatDateTime } = useOrgTime();
  const { ready, loading: authLoading } = useRequireRole(FACILITY_RECORD_ROLES);


  const [editingVisitId, setEditingVisitId] = useState<number | null>(null);
  const [editForm, setEditForm] = useState({ arrivedAt: "", departedAt: "" });
  // A departure the form itself rejects is flagged on the edited row's input; the row stays in edit mode.
  const [editDepartedError, setEditDepartedError] = useState<string | undefined>();
  const editDepartedRef = useRef<HTMLInputElement>(null);

  // Insert-for-others: the walk-in path neither the kiosk (live only) nor the
  // event roster mark (program-scoped, event window) can record.
  const [addOpened, { open: openAdd, close: closeAdd }] = useDisclosure(false);
  const [addForm, setAddForm] = useState({ personId: '', arrivedAt: '', departedAt: '' });
  const [addErrors, setAddErrors] = useState<AddErrors>({});
  const addPersonRef = useRef<HTMLInputElement>(null);
  const addArrivedRef = useRef<HTMLInputElement>(null);
  const addDepartedRef = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);

  const [closedOut, setClosedOut] = useState(false);
  const { data, error, reload } = useLoad<{ visits: Visit[] }>(
    ready ? (closedOut ? '/api/facility/visits?closedOut=true' : '/api/facility/visits') : null,
  );
  const [showRemoved, setShowRemoved] = useState(false);
  // No standing close ends a removed visit, so the closed-out view never lists one.
  const listRemoved = showRemoved && !closedOut;
  const { data: removedData, error: removedError, reload: reloadRemoved } = useLoad<RemovedAnswer>(
    ready && listRemoved ? '/api/facility/visits?removed=true' : null,
  );
  const removerNames = useMemo(
    () => new Map((removedData?.visits.Person ?? []).map((p) => [p.id, p.name])),
    [removedData],
  );
  const visits = useMemo(
    () => [...(data?.visits ?? []), ...(listRemoved ? removedData?.visits.Visit ?? [] : [])],
    [data, removedData, listRemoved],
  );
  const { data: peopleAnswer, error: peopleError, reload: reloadPeople } = useLoad<{ people?: { id: number; name: string | null; email: string }[] }>(
    addOpened ? '/api/people/search' : null,
  );
  const people = peopleAnswer?.people ?? [];
  const [sort, setSort] = useState<SortState>({ key: 'arrivedAt', dir: 'desc' });
  const [searchTerm, setSearchTerm] = useState('');
  const [confirmEditOpened, { open: openConfirmEdit, close: closeConfirmEdit }] = useDisclosure(false);
  const [pendingEditVisit, setPendingEditVisit] = useState<Visit | null>(null);
  const [confirmDeleteOpened, { open: openConfirmDelete, close: closeConfirmDelete }] = useDisclosure(false);
  const [pendingDeleteVisit, setPendingDeleteVisit] = useState<Visit | null>(null);

  const sortedVisits = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const matching = term
      ? visits.filter((v) =>
          [v.id, v.person?.name, v.person?.email, v.event?.name || 'Open Facility'].some((f) =>
            String(f ?? '').toLowerCase().includes(term),
          ),
        )
      : visits;
    // The server sends the closed-out list grouped by close.
    if (closedOut) return matching;
    return [...matching].sort((a, b) => {
      const av = sortValue(a, sort.key);
      const bv = sortValue(b, sort.key);
      const cmp = av < bv ? -1 : av > bv ? 1 : 0;
      return sort.dir === 'asc' ? cmp : -cmp;
    });
  }, [visits, sort, searchTerm, closedOut]);

  const toggleSort = (key: SortKey) =>
    setSort((s) => s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' });

  // The Select is searchable over the whole directory the search endpoint returns.
  const openAddModal = () => {
    setAddErrors({});
    setAddForm({ personId: '', arrivedAt: '', departedAt: '' });
    openAdd();
  };

  const handleAdd = async () => {
    // Instant feedback only — server remains the trust boundary.
    const errors: AddErrors = {
      personId: addForm.personId ? undefined : 'Choose a person.',
      arrivedAt: addForm.arrivedAt ? undefined : 'Arrival time is required.',
      departedAt: addForm.departedAt ? departureError(addForm.arrivedAt, addForm.departedAt) : 'Departure time is required.',
    };
    setAddErrors(errors);
    const firstBroken = errors.personId ? addPersonRef : errors.arrivedAt ? addArrivedRef : errors.departedAt ? addDepartedRef : null;
    if (firstBroken) {
      firstBroken.current?.focus();
      return;
    }
    setAdding(true);
    try {
      await api('/api/facility/visits/insert', {
        method: 'POST',
        body: JSON.stringify({
          personId: Number(addForm.personId),
          arrivedAt: fromDatetimeLocal(addForm.arrivedAt),
          departedAt: fromDatetimeLocal(addForm.departedAt),
        }),
      });
      showSuccess('Visit added.');
      closeAdd();
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setAdding(false);
    }
  };

  const handleEditClick = (visit: Visit) => {
    setPendingEditVisit(visit);
    openConfirmEdit();
  };

  const confirmEditClick = () => {
    if (!pendingEditVisit) return;
    closeConfirmEdit();
    setEditDepartedError(undefined);
    setEditingVisitId(pendingEditVisit.id);
    setEditForm({
      arrivedAt: toDatetimeLocal(pendingEditVisit.arrivedAt),
      departedAt: toDatetimeLocal(pendingEditVisit.departedAt ?? null)
    });
    setPendingEditVisit(null);
  };

  const handleSaveEdit = async (id: number) => {
    // Instant feedback only — server remains the trust boundary.
    const departedError = editForm.departedAt
      ? departureError(editForm.arrivedAt, editForm.departedAt)
      : "Departure time is required to close this visit.";
    setEditDepartedError(departedError);
    if (departedError) {
      editDepartedRef.current?.focus();
      return;
    }
    try {
      await api(`/api/facility/visits`, {
        method: 'PATCH',
        body: JSON.stringify({
          visitId: id,
          arrivedAt: editForm.arrivedAt ? fromDatetimeLocal(editForm.arrivedAt) : undefined,
          departedAt: editForm.departedAt ? fromDatetimeLocal(editForm.departedAt) : undefined
        })
      });
      showSuccess("Visit updated successfully.");
      setEditingVisitId(null);
    } catch (e) {
      showError(errorMessage(e));
    }
  };

  const handleDeleteClick = (visit: Visit) => {
    setPendingDeleteVisit(visit);
    openConfirmDelete();
  };

  const confirmDeleteClick = async () => {
    if (!pendingDeleteVisit) return;
    const id = pendingDeleteVisit.id;
    closeConfirmDelete();
    setPendingDeleteVisit(null);
    try {
      await api(`/api/facility/visits`, { method: 'DELETE', body: JSON.stringify({ visitId: id }) });
      showSuccess("Visit deleted.");
    } catch (e) {
      showError(errorMessage(e));
    }
  };

  const handleRestore = async (id: number) => {
    try {
      await api('/api/facility/visits/restore', { method: 'POST', body: JSON.stringify({ visitId: id }) });
      showSuccess("Visit restored.");
    } catch (e) {
      showError(errorMessage(e));
    }
  };

  if (authLoading) {
    return <PageLoader />;
  }

  if (!ready) return null;

  return (
    <Stack>
      <VisitsToolbar
        searchTerm={searchTerm}
        setSearchTerm={setSearchTerm}
        closedOut={closedOut}
        setClosedOut={setClosedOut}
        showRemoved={showRemoved}
        setShowRemoved={setShowRemoved}
        onAdd={openAddModal}
      />

      {error && <LoadError what="the visits" message={error} onRetry={reload} />}
      {listRemoved && removedError && <LoadError what="the removed visits" message={removedError} onRetry={reloadRemoved} />}
      {!data && !error && <Center py="xl"><Loader /></Center>}

      {data && <VisitsTable
        sortedVisits={sortedVisits}
        sort={sort}
        onSort={toggleSort}
        closedOut={closedOut}
        listRemoved={listRemoved}
        removerNames={removerNames}
        formatDateTime={formatDateTime}
        editingVisitId={editingVisitId}
        editForm={editForm}
        setEditForm={setEditForm}
        editDepartedError={editDepartedError}
        setEditDepartedError={setEditDepartedError}
        editDepartedRef={editDepartedRef}
        onSaveEdit={handleSaveEdit}
        onCancelEdit={() => setEditingVisitId(null)}
        onEdit={handleEditClick}
        onDelete={handleDeleteClick}
        onRestore={handleRestore}
      />}

      <AddVisitModal
        opened={addOpened}
        onClose={closeAdd}
        addForm={addForm}
        setAddForm={setAddForm}
        addErrors={addErrors}
        setAddErrors={setAddErrors}
        personRef={addPersonRef}
        arrivedRef={addArrivedRef}
        departedRef={addDepartedRef}
        people={people}
        peopleError={peopleError}
        reloadPeople={reloadPeople}
        adding={adding}
        onAdd={handleAdd}
      />

      <ConfirmEditModal opened={confirmEditOpened} onClose={closeConfirmEdit} onConfirm={confirmEditClick} />

      <ConfirmDeleteModal opened={confirmDeleteOpened} onClose={closeConfirmDelete} onConfirm={confirmDeleteClick} />
    </Stack>
  );
}
