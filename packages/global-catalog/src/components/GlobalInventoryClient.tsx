"use client";
import { useState } from "react";
import {
  ActionIcon, Badge, Button, Checkbox, Group, Modal, Pagination, Select,
  Table, Text, TextInput, Title, Tooltip,
} from "@mantine/core";
import { useDisclosure, useDebouncedValue } from "@mantine/hooks";
import { IconArchive, IconArchiveOff, IconEdit, IconLink, IconPlus } from "@tabler/icons-react";
import { formatGtinDisplay } from "../lib/gtin";
import { ItemCreateBodySchema, ItemUpdateBodySchema } from "../lib/bodies";
import { api, lastPage, useCanManage, useLoad } from "./api";
import { fieldErrors, type FieldErrors } from "./fieldErrors";
import { errorMessage, LoadError, showError, showSuccess, useSetUrlFilters, useUrlChoice, useUrlFilter, useUrlPage } from "@checkin/component-ui";
import { USAGE_BEHAVIORS } from "./viewTypes";
import type { CategoryRow, ItemRow, SubcategoryRow, UsageBehavior } from "./viewTypes";
import ItemReferencesModal from "./ItemReferencesModal";
import { SortTh, THEAD_STYLE } from "./sortableTable";

// Items use real server pagination: one PAGE_SIZE page of rows plus a separate
// count endpoint for the total (a scalar total can't ride the list's model-bag
// response — the stripper drops non-model keys, design §7 — so it rides the
// synthetic CatalogItemCount model).
const PAGE_SIZE = 50;
const SORT_COLS = ["name", "id", "category"] as const;
type SortCol = (typeof SORT_COLS)[number];
const SORT_DIRS = ["asc", "desc"] as const;
const EMPTY_FORM = { name: "", categoryId: "", subcategoryId: "", usageBehavior: "" as UsageBehavior | "" };
const ITEM_WORDS = { name: "Enter a name", usageBehavior: "Select a usage behavior", categoryId: "Select a category", subcategoryId: "Select a subcategory" };

export default function GlobalInventoryClient() {
  const canEdit = useCanManage();

  const [archived, setArchived] = useUrlFilter("archived");
  const showArchived = archived === "1";
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebouncedValue(search, 300);
  const [sortBy] = useUrlChoice("sortBy", SORT_COLS, "name");
  const [sortDir] = useUrlChoice("sortDir", SORT_DIRS, "asc");
  const setFilters = useSetUrlFilters();

  const [modalOpen, { open, close }] = useDisclosure(false);
  const [editItem, setEditItem] = useState<ItemRow | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formErrors, setFormErrors] = useState<FieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<ItemRow | null>(null);
  const [archiveOpen, { open: openArchive, close: closeArchive }] = useDisclosure(false);
  const [archiving, setArchiving] = useState(false);
  const [refsTarget, setRefsTarget] = useState<ItemRow | null>(null);
  const [refsOpen, { open: openRefs, close: closeRefs }] = useDisclosure(false);

  const itemFilter = new URLSearchParams();
  if (debouncedSearch) itemFilter.set("q", debouncedSearch);
  if (showArchived) itemFilter.set("includeArchived", "true");
  const countLoad = useLoad<{ total: number }>(`/items/count?${itemFilter}`, { keepPrevious: true });
  const total = countLoad.data?.total ?? 0;
  const [page, setPage] = useUrlPage(countLoad.data ? lastPage(countLoad.data.total, PAGE_SIZE) : null);
  const itemParams = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE), sortBy, sortDir, ...Object.fromEntries(itemFilter) });
  const itemsLoad = useLoad<ItemRow[]>(`/items?${itemParams}`, { keepPrevious: true });
  const items = itemsLoad.data;
  const itemsError = itemsLoad.error ?? countLoad.error;

  const categoriesLoad = useLoad<CategoryRow[]>("/categories");
  const subcategoriesLoad = useLoad<SubcategoryRow[]>(modalOpen && !editItem && form.categoryId ? `/subcategories?categoryId=${form.categoryId}` : null);
  const optionsError = categoriesLoad.error ?? subcategoriesLoad.error;

  function toggleSort(col: SortCol) {
    const dir = sortBy === col && sortDir === "asc" ? "desc" : "asc";
    setFilters({ sortBy: col === "name" ? null : col, sortDir: dir === "asc" ? null : dir });
  }

  function openCreate() {
    setEditItem(null);
    setForm(EMPTY_FORM);
    setFormErrors({});
    open();
  }

  function openEdit(item: ItemRow) {
    setEditItem(item);
    setForm({ name: item.name, categoryId: String(item.categoryId), subcategoryId: String(item.subcategoryId), usageBehavior: item.usageBehavior as UsageBehavior });
    setFormErrors({});
    open();
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const body = editItem
      ? { name: form.name, usageBehavior: form.usageBehavior || undefined }
      : { name: form.name, categoryId: parseInt(form.categoryId, 10), subcategoryId: parseInt(form.subcategoryId, 10), usageBehavior: form.usageBehavior };
    const refused = fieldErrors(editItem ? ItemUpdateBodySchema : ItemCreateBodySchema, body, ITEM_WORDS);
    if (refused) { setFormErrors(refused); return; }
    setSubmitting(true);
    try {
      if (editItem) {
        await api(`/items/${editItem.gtin13}`, { method: "PUT", body: JSON.stringify(body) });
        showSuccess("Item updated");
      } else {
        await api("/items", { method: "POST", body: JSON.stringify(body) });
        showSuccess("Item created");
      }
      close();
    } catch (err) {
      showError(errorMessage(err));
    } finally { setSubmitting(false); }
  }

  async function handleArchive() {
    if (!archiveTarget) return;
    setArchiving(true);
    try {
      await api(`/items/${archiveTarget.gtin13}/archive`, { method: "POST" });
      closeArchive();
      showSuccess("Item archived");
    } catch (err) {
      showError(errorMessage(err));
    } finally { setArchiving(false); }
  }

  async function handleUnarchive(gtin13: string) {
    try {
      await api(`/items/${gtin13}/unarchive`, { method: "POST" });
      showSuccess("Item unarchived");
    } catch (err) {
      showError(errorMessage(err));
    }
  }

  const categoryOptions = (categoriesLoad.data ?? []).map((c) => ({ value: String(c.id), label: `${c.letter} — ${c.name}` }));
  // A retry keeps the previous category's options in `data`, so only this category's can be picked.
  const subcategoryOptions = (subcategoriesLoad.data ?? []).filter((s) => String(s.categoryId) === form.categoryId).map((s) => ({ value: String(s.id), label: `${String(s.number).padStart(2, "0")} — ${s.name}` }));
  const usageBehaviorOptions = USAGE_BEHAVIORS.map((v) => ({ value: v, label: v }));
  const colSpan = 5 + (canEdit ? 1 : 0) + (showArchived ? 1 : 0);
  const totalPages = lastPage(total, PAGE_SIZE);

  return (
    <>
      <Group justify="space-between" mb="md">
        <Title order={3}>Global Catalog</Title>
        {canEdit && <Button leftSection={<IconPlus size={16} />} onClick={openCreate}>Add Item</Button>}
      </Group>

          <Group mb="md" justify="space-between" align="flex-end">
            <TextInput aria-label="Search items" placeholder="Search items…" description="Matches name, Part ID, store or mfr part #, category or subcategory" value={search} onChange={(e) => { setSearch(e.currentTarget.value); if (page > 1) setFilters({}); }} style={{ flex: "1 1 320px" }} miw={0} />
            <Checkbox label="Show archived parts" checked={showArchived} onChange={(e) => setArchived(e.currentTarget.checked ? "1" : "")} />
          </Group>

          {itemsError && <LoadError what="items" message={itemsError} onRetry={() => { itemsLoad.reload(); countLoad.reload(); }} />}
          {!itemsError && <Table striped highlightOnHover withTableBorder verticalSpacing="xs">
            <Table.Thead style={THEAD_STYLE}>
              <Table.Tr>
                <SortTh label="Name" active={sortBy === "name"} dir={sortDir} onSort={() => toggleSort("name")} />
                <SortTh label="Part ID" active={sortBy === "id"} dir={sortDir} onSort={() => toggleSort("id")} />
                <SortTh label="Category" active={sortBy === "category"} dir={sortDir} onSort={() => toggleSort("category")} />
                <Table.Th>Subcategory</Table.Th>
                <Table.Th>Usage</Table.Th>
                {showArchived && <Table.Th>Archived</Table.Th>}
                {canEdit && <Table.Th w={120}>Actions</Table.Th>}
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {items === null ? (
                <Table.Tr><Table.Td colSpan={colSpan}><Text c="dimmed">Loading…</Text></Table.Td></Table.Tr>
              ) : items.length === 0 ? (
                <Table.Tr><Table.Td colSpan={colSpan}><Text c="dimmed">No items found</Text></Table.Td></Table.Tr>
              ) : items.map((item) => (
                <Table.Tr key={item.gtin13}>
                  <Table.Td>{item.name}</Table.Td>
                  <Table.Td ff="monospace">{formatGtinDisplay(item.gtin13)}</Table.Td>
                  <Table.Td>{item.category.name}</Table.Td>
                  <Table.Td>{item.subcategory.name}</Table.Td>
                  <Table.Td>{item.usageBehavior}</Table.Td>
                  {showArchived && <Table.Td>{item.archivedAt ? <Badge color="orange" variant="light" size="sm">Archived</Badge> : null}</Table.Td>}
                  {canEdit && (
                    <Table.Td>
                      <Group gap={4} wrap="nowrap">
                        <Tooltip label="View references"><ActionIcon aria-label="View references" variant="subtle" color="gray" onClick={() => { setRefsTarget(item); openRefs(); }}><IconLink size={16} /></ActionIcon></Tooltip>
                        <Tooltip label="Edit"><ActionIcon aria-label="Edit" variant="subtle" onClick={() => openEdit(item)}><IconEdit size={16} /></ActionIcon></Tooltip>
                        {!item.archivedAt && <Tooltip label="Archive"><ActionIcon aria-label="Archive" variant="subtle" color="orange" onClick={() => { setArchiveTarget(item); openArchive(); }}><IconArchive size={16} /></ActionIcon></Tooltip>}
                        {item.archivedAt && <Tooltip label="Unarchive"><ActionIcon aria-label="Unarchive" variant="subtle" color="green" onClick={() => handleUnarchive(item.gtin13)}><IconArchiveOff size={16} /></ActionIcon></Tooltip>}
                      </Group>
                    </Table.Td>
                  )}
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>}
          {!itemsError && totalPages > 1 && (
            <Group justify="space-between" mt="md">
              <Text size="sm" c="dimmed">{total} item{total === 1 ? "" : "s"}</Text>
              <Pagination value={page} onChange={setPage} total={totalPages} />
            </Group>
          )}

      <Modal opened={modalOpen} onClose={close} title={editItem ? "Edit Item" : "Add Item"} centered>
        <form onSubmit={handleSubmit}>
          {optionsError && <LoadError what="categories" message={optionsError} onRetry={() => { categoriesLoad.reload(); subcategoriesLoad.reload(); }} />}
          <TextInput label="Name" value={form.name} error={formErrors.name} onChange={(e) => { setForm({ ...form, name: e.currentTarget.value }); setFormErrors({ ...formErrors, name: undefined }); }} required mb="sm" data-autofocus />
          <Select label="Usage Behavior" data={usageBehaviorOptions} value={form.usageBehavior || null} error={formErrors.usageBehavior} onChange={(v) => { setForm({ ...form, usageBehavior: (v as UsageBehavior) ?? "" }); setFormErrors({ ...formErrors, usageBehavior: undefined }); }} placeholder="Select usage behavior" required mb="sm" />
          {!editItem && (
            <>
              <Select label="Category" data={categoryOptions} value={form.categoryId || null} error={formErrors.categoryId} onChange={(v) => { setForm({ ...form, categoryId: v ?? "", subcategoryId: "" }); setFormErrors({ ...formErrors, categoryId: undefined }); }} placeholder="Select category" required mb="sm" nothingFoundMessage="No categories — add them in Categories" />
              <Select label="Subcategory" data={subcategoryOptions} value={form.subcategoryId || null} error={formErrors.subcategoryId} onChange={(v) => { setForm({ ...form, subcategoryId: v ?? "" }); setFormErrors({ ...formErrors, subcategoryId: undefined }); }} placeholder={form.categoryId ? "Select subcategory" : "Select a category first"} required disabled={!form.categoryId} mb="md" nothingFoundMessage="No subcategories for this category" />
            </>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={close}>Cancel</Button>
            <Button type="submit" loading={submitting}>{editItem ? "Save" : "Create"}</Button>
          </Group>
        </form>
      </Modal>

      <Modal opened={archiveOpen} onClose={closeArchive} title="Confirm Archive" centered>
        <Text mb="lg">Archive <strong>{archiveTarget?.name}</strong> ({archiveTarget && formatGtinDisplay(archiveTarget.gtin13)})? Archived parts will not appear in the catalog by default.</Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={closeArchive}>Cancel</Button>
          <Button color="orange" loading={archiving} onClick={handleArchive}>Archive</Button>
        </Group>
      </Modal>

      <ItemReferencesModal item={refsTarget} opened={refsOpen} onClose={closeRefs} canEdit={canEdit} />
    </>
  );
}
