"use client";
import { useState } from "react";
import { Button, Checkbox, Group, Select, Table, Text, Title } from "@mantine/core";
import { act, api, paged, useCanWrite, useLoad, useOwners } from "../components/api";
import { formatCents } from "@checkin/money";
import { ConfirmButton, LoadError, Pager, useUrlPage } from "@checkin/component-ui";
import type { GiftRow } from "./transactions";

const donorName = (g: GiftRow) => [g.donorFirstName, g.donorLastName].filter(Boolean).join(" ") || "—";

/** /donations/unassigned — gifts that still need an owner or an organizational-level mark. */
export default function UnassignedPage() {
  const canWrite = useCanWrite();
  const [page, setPage] = useUrlPage();
  const gifts = useLoad<GiftRow[]>(paged("/transactions/unassigned", page), { keepPrevious: true });
  const owners = useOwners();
  const [choice, setChoice] = useState<Record<number, string | null>>({});
  const [applyRule, setApplyRule] = useState<Record<number, boolean>>({});
  const ownerOptions = (owners.data ?? []).map((o) => ({ value: String(o.id), label: o.name }));

  const assign = (g: GiftRow) =>
    act(
      () => api(`/transactions/${g.id}/owner`, {
        method: "PATCH",
        body: JSON.stringify({ budgetOwnerId: Number(choice[g.id]), assignFutureMatchingComment: applyRule[g.id] ?? false }),
      }),
      "Owner assigned",
      gifts.reload,
    );
  const orgLevel = (g: GiftRow) =>
    act(() => api(`/transactions/${g.id}/organizational-level`, { method: "PATCH" }), "Marked organizational-level", gifts.reload);

  return (
    <>
      <Title order={3} mb="md">Unassigned gifts</Title>
      <Text size="sm" c="dimmed" mb="md">Both decisions are final once saved.</Text>
      {gifts.error && <LoadError what="unassigned gifts" message={gifts.error} onRetry={gifts.reload} />}
      {owners.error && <LoadError what="buckets" message={owners.error} onRetry={owners.reload} />}
      {gifts.data?.length === 0 && <Text c="dimmed">Nothing waiting.</Text>}
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Donor</Table.Th><Table.Th>Company</Table.Th><Table.Th>Comment</Table.Th>
            <Table.Th>Donation</Table.Th><Table.Th>Match</Table.Th>{canWrite && <Table.Th>Owner</Table.Th>}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {(gifts.data ?? []).map((g) => (
            <Table.Tr key={g.id}>
              <Table.Td>{donorName(g)}</Table.Td>
              <Table.Td>{g.companyName ?? "—"}</Table.Td>
              <Table.Td>{g.donorComment ?? "—"}</Table.Td>
              <Table.Td>{formatCents(g.donationAmountCents)}</Table.Td>
              <Table.Td>{formatCents(g.matchAmountCents)}</Table.Td>
              {canWrite && (
                <Table.Td>
                  <Group gap="xs" wrap="nowrap">
                    <Select size="xs" placeholder="Owner" data={ownerOptions} value={choice[g.id] ?? null}
                      onChange={(v) => setChoice((c) => ({ ...c, [g.id]: v }))} w={180} />
                    <Checkbox size="xs" label="Rule for this comment" checked={applyRule[g.id] ?? false}
                      onChange={(e) => setApplyRule((r) => ({ ...r, [g.id]: e.currentTarget.checked }))} />
                    <Button size="xs" disabled={!choice[g.id]} onClick={() => assign(g)}>Assign</Button>
                    <ConfirmButton
                      size="xs" variant="light"
                      label="Org level"
                      title="Mark this gift organizational-level?"
                      loss={
                        <>
                          This is final: the gift from donor <strong>{donorName(g)}</strong>, company <strong>{g.companyName ?? "—"}</strong>,
                          with a donation of {formatCents(g.donationAmountCents)} and a match of {formatCents(g.matchAmountCents)},
                          can never be assigned an owner afterwards.
                        </>
                      }
                      onConfirm={() => orgLevel(g)}
                    />
                  </Group>
                </Table.Td>
              )}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Pager page={page} onChange={setPage} rows={gifts.data} />
    </>
  );
}
