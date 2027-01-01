"use client";
import { Table, Text, Title } from "@mantine/core";
import { act, api, ownerName, paged, useCanWrite, useLoad, useOwners, useWhen } from "../components/api";
import { ConfirmButton, LoadError, Pager, useUrlPage } from "@checkin/component-ui";

interface RuleRow { id: number; comment: string; budgetOwnerId: number; createdAt: string }

/** /donations/comment-rules — donor comments that assign an owner automatically. */
export default function CommentRulesPage() {
  const when = useWhen();
  const canWrite = useCanWrite();
  const [page, setPage] = useUrlPage();
  const rules = useLoad<RuleRow[]>(paged("/comment-rules", page), { keepPrevious: true });
  const owners = useOwners();

  return (
    <>
      <Title order={3} mb="md">Comment rules</Title>
      <Text size="sm" c="dimmed" mb="md">Created from the unassigned queue; an exact comment match assigns the owner at upload.</Text>
      {rules.error && <LoadError what="comment rules" message={rules.error} onRetry={rules.reload} />}
      <Table striped>
        <Table.Thead>
          <Table.Tr><Table.Th>Comment</Table.Th><Table.Th>Owner</Table.Th><Table.Th>Created</Table.Th><Table.Th /></Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {(rules.data ?? []).map((r) => (
            <Table.Tr key={r.id}>
              <Table.Td>{r.comment}</Table.Td>
              <Table.Td>{ownerName(owners.data, r.budgetOwnerId)}</Table.Td>
              <Table.Td>{when(r.createdAt)}</Table.Td>
              <Table.Td>
                {canWrite && (
                  <ConfirmButton
                    size="xs" variant="light"
                    label="Delete"
                    title="Delete this rule?"
                    loss={
                      <>
                        New gifts with the comment <strong>{r.comment}</strong> will no longer
                        go to <strong>{ownerName(owners.data, r.budgetOwnerId)}</strong> at upload. A new rule
                        can only be made from the unassigned queue.
                      </>
                    }
                    onConfirm={() => act(() => api(`/comment-rules/${r.id}`, { method: "DELETE" }), "Rule deleted", rules.reload)}
                  />
                )}
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      <Pager page={page} onChange={setPage} rows={rules.data} />
    </>
  );
}
