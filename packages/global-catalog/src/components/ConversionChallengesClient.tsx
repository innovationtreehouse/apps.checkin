"use client";
import { useState } from "react";
import { Button, Stack, Table, Text, Title } from "@mantine/core";
import { formatGtinDisplay } from "../lib/gtin";
import { api, useLoad } from "./api";
import { ConfirmButton, errorMessage, LoadError, showError, showSuccess, useOrgTimeFormat } from "@checkin/component-ui";
import type { ConversionChallengeRow } from "./viewTypes";

const PAGE_LIMIT = 200;

export default function ConversionChallengesClient() {
  const { formatDate } = useOrgTimeFormat();
  const { data: challenges, error, reload } = useLoad<ConversionChallengeRow[]>(`/conversion-challenges?page=1&limit=${PAGE_LIMIT}`);
  const [acting, setActing] = useState<number | null>(null);

  async function handleAccept(id: number) {
    setActing(id);
    try {
      await api(`/conversion-challenges/${id}/accept`, { method: "POST" });
      showSuccess("Challenge accepted — conversion factor updated");
    } catch (e) { showError(errorMessage(e)); }
    finally { setActing(null); }
  }

  async function handleReject(id: number) {
    setActing(id);
    try {
      await api(`/conversion-challenges/${id}/reject`, { method: "POST" });
      showSuccess("Challenge rejected");
      return true;
    } catch (e) { showError(errorMessage(e)); return false; }
    finally { setActing(null); }
  }

  function keyLabel(c: ConversionChallengeRow) {
    return c.itemReference.partNumber ?? c.itemReference.descriptionNormalized ?? "—";
  }

  return (
    <>
      <Title order={3} mb="xs">Conversion Factor Challenges</Title>
      <Text size="sm" c="dimmed" mb="md">Organization managers have flagged these learned conversion factors as incorrect. Accepting updates the factor and increments the version; rejecting leaves it unchanged.</Text>

      {error ? <LoadError what="conversion challenges" message={error} onRetry={reload} /> : challenges === null ? <Text c="dimmed">Loading…</Text> : challenges.length === 0 ? (
        <Text c="dimmed">No pending conversion factor challenges.</Text>
      ) : (
        <Table striped highlightOnHover withTableBorder>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Organization</Table.Th>
              <Table.Th>Item</Table.Th>
              <Table.Th>Manufacturer</Table.Th>
              <Table.Th>Retailer</Table.Th>
              <Table.Th>Key</Table.Th>
              <Table.Th>Current</Table.Th>
              <Table.Th>Proposed</Table.Th>
              <Table.Th>Reason</Table.Th>
              <Table.Th>Submitted</Table.Th>
              <Table.Th w={160}>Actions</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {challenges.map((c) => (
              <Table.Tr key={c.id}>
                <Table.Td>{c.orgName}</Table.Td>
                <Table.Td>
                  <Text size="sm">{c.itemReference.item.name}</Text>
                  <Text size="xs" c="dimmed" ff="monospace">{formatGtinDisplay(c.itemReference.gtin13)}</Text>
                </Table.Td>
                <Table.Td>{c.itemReference.manufacturer ?? <Text c="dimmed" size="sm">—</Text>}</Table.Td>
                <Table.Td>{c.itemReference.retailer ?? <Text c="dimmed" size="sm">—</Text>}</Table.Td>
                <Table.Td><Text size="sm" ff={c.itemReference.partNumber ? "monospace" : undefined}>{keyLabel(c)}</Text></Table.Td>
                <Table.Td><Text size="sm">{c.currentFactor}x</Text></Table.Td>
                <Table.Td><Text size="sm" fw={600} c="blue">{c.proposedFactor}x</Text></Table.Td>
                <Table.Td maw={200}><Text size="sm" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{c.reason}</Text></Table.Td>
                <Table.Td>{formatDate(c.createdAt)}</Table.Td>
                <Table.Td>
                  <Stack gap={4}>
                    <Button size="xs" color="green" loading={acting === c.id} onClick={() => handleAccept(c.id)}>Accept</Button>
                    <ConfirmButton
                      size="xs" variant="light" loading={acting === c.id}
                      label="Reject"
                      title="Reject this challenge?"
                      loss={
                        <>
                          This rejects <strong>{c.orgName}</strong>&apos;s challenge to change the factor
                          for <strong>{c.itemReference.item.name}</strong> ({keyLabel(c)}) from {c.currentFactor}x
                          to {c.proposedFactor}x. The factor is left as it is. The challenge can&apos;t be reopened:
                          they would have to file a new one.
                        </>
                      }
                      onConfirm={() => handleReject(c.id)}
                    />
                  </Stack>
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </>
  );
}
