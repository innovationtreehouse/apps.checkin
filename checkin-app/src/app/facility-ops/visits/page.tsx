"use client";

import { useState, useRef } from 'react';
import { Box, Button, Center, Group, Loader, Pagination, Stack, Text } from '@mantine/core';
import { useDebouncedValue, useDisclosure } from '@mantine/hooks';
import { useRequireRole } from '@/hooks/useRequireRole';
import { FACILITY_RECORD_ROLES } from '@/lib/nav/sections/facilityOps';
import { errorMessage, lastPage, LoadError, PAGE_SIZE, showError, showSuccess, useSetUrlFilters, useUrlChoice, useUrlFilter, useUrlPage } from '@checkin/component-ui';
import { api, useLoad } from '@/lib/api';
import { useOrgTime } from '@/components/TimezoneProvider';
import { AddVisitModal } from './AddVisitModal';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { ConfirmEditModal } from './ConfirmEditModal';
import { VisitsTable } from './VisitsTable';
import { VisitsToolbar } from './VisitsToolbar';
import { departureError } from '@/lib/visitTimes';
import { SORT_DIRS, SORT_KEYS, type AddErrors, type SortKey, type Visit, type VisitsAnswer } from './visits';

import { PageLoader } from "@/components/ui/PageLoader";

export default function AdminVisitsPage() {
  const { formatDateTime, toDatetimeLocal, fromDatetimeLocal } = useOrgTime();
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

  const [closedOutParam, setClosedOut] = useUrlFilter('closedOut');
  const closedOut = closedOutParam === '1';
  const [removedParam] = useUrlFilter('removed');
  const showRemoved = removedParam === '1';
  // No standing close ends a removed visit, so the closed-out view never lists one.
  const listRemoved = showRemoved && !closedOut;
  const [from, setFrom] = useUrlFilter('from');
  const [to, setTo] = useUrlFilter('to');
  const [sortKey] = useUrlChoice('sortBy', SORT_KEYS, 'arrivedAt');
  const [sortDir] = useUrlChoice('sortDir', SORT_DIRS, 'desc');
  const setFilters = useSetUrlFilters();
  // Set by a link from another page, which names its visit or person by id.
  const [visitParam] = useUrlFilter('visit');
  const [personParam] = useUrlFilter('person');
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch] = useDebouncedValue(searchTerm.trim(), 300);

  const filter = new URLSearchParams();
  if (debouncedSearch) filter.set('q', debouncedSearch);
  if (visitParam) filter.set('visit', visitParam);
  if (personParam) filter.set('person', personParam);
  if (from) filter.set('from', from);
  if (to) filter.set('to', to);
  if (closedOut) filter.set('closedOut', 'true');
  if (listRemoved) filter.set('removed', 'true');
  const { data: count, error: countError, reload: reloadCount } = useLoad<{ total: number }>(
    ready ? `/api/facility/visits/count?${filter}` : null, { keepPrevious: true },
  );
  const [page, setPage] = useUrlPage(count ? lastPage(count.total) : null);
  const listQuery = new URLSearchParams({ page: String(page), sortBy: sortKey, sortDir, ...Object.fromEntries(filter) });
  const { data, error: listError, loading, retrying, reload: reloadList } = useLoad<VisitsAnswer>(
    ready ? `/api/facility/visits?${listQuery}` : null, { keepPrevious: true },
  );
  const error = listError ?? countError;
  const stale = loading || retrying;
  const reload = () => { void reloadList(); void reloadCount(); };

  const answer = data?.visits ?? [];
  const visits = Array.isArray(answer) ? answer : answer.Visit;
  const removerNames = new Map(Array.isArray(answer) ? [] : answer.Person.map((p) => [p.id, p.name]));
  const { data: peopleAnswer, error: peopleError, reload: reloadPeople } = useLoad<{ people?: { id: number; name: string | null; email: string }[] }>(
    addOpened ? '/api/people/search' : null,
  );
  const people = peopleAnswer?.people ?? [];
  const [confirmEditOpened, { open: openConfirmEdit, close: closeConfirmEdit }] = useDisclosure(false);
  const [pendingEditVisit, setPendingEditVisit] = useState<Visit | null>(null);
  const [confirmDeleteOpened, { open: openConfirmDelete, close: closeConfirmDelete }] = useDisclosure(false);
  const [pendingDeleteVisit, setPendingDeleteVisit] = useState<Visit | null>(null);

  const search = (term: string) => {
    setSearchTerm(term);
    if (page > 1) setFilters({});
  };

  const toggleSort = (key: SortKey) => {
    const dir = sortKey === key && sortDir === 'asc' ? 'desc' : 'asc';
    setFilters({ sortBy: key === 'arrivedAt' ? null : key, sortDir: dir === 'desc' ? null : dir });
  };

  // The Removed column goes with the switch, so a sort on it does too.
  const setShowRemoved = (show: boolean) =>
    setFilters({ removed: show ? '1' : null, ...(!show && sortKey === 'deletedAt' ? { sortBy: null, sortDir: null } : {}) });

  // The Select is searchable over the whole directory the search endpoint returns.
  const openAddModal = () => {
    setAddErrors({});
    setAddForm({ personId: '', arrivedAt: '', departedAt: '' });
    openAdd();
  };

  const handleAdd = async () => {
    const arrivedAt = fromDatetimeLocal(addForm.arrivedAt);
    const departedAt = fromDatetimeLocal(addForm.departedAt);
    // Instant feedback only — server remains the trust boundary.
    const errors: AddErrors = {
      personId: addForm.personId ? undefined : 'Choose a person.',
      arrivedAt: addForm.arrivedAt ? undefined : 'Arrival time is required.',
      departedAt: addForm.departedAt ? departureError(arrivedAt, departedAt) : 'Departure time is required.',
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
          arrivedAt,
          departedAt,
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
    const arrivedAt = fromDatetimeLocal(editForm.arrivedAt);
    const departedAt = fromDatetimeLocal(editForm.departedAt);
    // Instant feedback only — server remains the trust boundary.
    const departedError = editForm.departedAt
      ? departureError(arrivedAt, departedAt)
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
          arrivedAt: editForm.arrivedAt ? arrivedAt : undefined,
          departedAt: editForm.departedAt ? departedAt : undefined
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
        setSearchTerm={search}
        from={from}
        setFrom={setFrom}
        to={to}
        setTo={setTo}
        closedOut={closedOut}
        setClosedOut={(on) => setClosedOut(on ? '1' : '')}
        showRemoved={showRemoved}
        setShowRemoved={setShowRemoved}
        onAdd={openAddModal}
      />

      {(visitParam || personParam) && <Group gap="sm">
        <Text size="sm">
          {visitParam ? `Showing visit #${visitParam}` : `Showing one person's visits${visits[0]?.person?.name && !stale ? `: ${visits[0].person.name}` : ''}`}
        </Text>
        <Button size="xs" variant="default" onClick={() => setFilters({ visit: null, person: null, from: null, to: null, removed: null })}>Show all visits</Button>
      </Group>}

      {error && <LoadError what="the visits" message={error} onRetry={reload} />}
      {!data && !error && <Center py="xl"><Loader /></Center>}

      {data && <Box aria-busy={stale} style={{ opacity: stale ? 0.5 : 1 }}>
        <VisitsTable
          visits={visits}
          sort={{ key: sortKey, dir: sortDir }}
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
        />
      </Box>}

      {count && <Group justify="space-between">
        <Text size="sm" c="dimmed">
          {count.total} visit{count.total === 1 ? '' : 's'} · Page {page} of {lastPage(count.total)}
        </Text>
        {count.total > PAGE_SIZE && <Pagination value={page} onChange={setPage} total={lastPage(count.total)} />}
      </Group>}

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
