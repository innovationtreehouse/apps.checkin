import { Group, Table, UnstyledButton } from "@mantine/core";
import { IconChevronDown, IconChevronUp, IconSelector } from "@tabler/icons-react";

/** A list header that stays put while its rows scroll. */
export const THEAD_STYLE = { position: "sticky" as const, top: 0, background: "var(--mantine-color-body)", zIndex: 1 };

export function SortIcon({ active, dir }: { active: boolean; dir: "asc" | "desc" }) {
  if (!active) return <IconSelector size={14} />;
  return dir === "asc" ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />;
}

/** A column header whose label is the button that sorts by it. */
export function SortTh({ label, active, dir, onSort }: { label: string; active: boolean; dir: "asc" | "desc"; onSort: () => void }) {
  return (
    <Table.Th style={{ whiteSpace: "nowrap" }} aria-sort={active ? (dir === "asc" ? "ascending" : "descending") : "none"}>
      <UnstyledButton w="100%" style={{ font: "inherit" }} onClick={onSort}>
        <Group gap={4} wrap="nowrap">{label} <SortIcon active={active} dir={dir} /></Group>
      </UnstyledButton>
    </Table.Th>
  );
}
