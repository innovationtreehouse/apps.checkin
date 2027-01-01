"use client";

import { useState } from "react";
import { Badge, Button, Group, Stack, Table, Text, TextInput, Title } from "@mantine/core";
import { ConfirmButton, LoadError, errorMessage, showError } from "@checkin/component-ui";
import { PageLoader } from "@/components/ui/PageLoader";
import { useRequireRole } from "@/hooks/useRequireRole";
import { api, useLoad } from "@/lib/api";
import { isValidEmail } from "@/lib/emergencyContacts/identity";
import { FINANCE_ROLES } from "@/lib/nav/sections/finance";

interface Alias {
  id: number;
  address: string;
  approvedAt: string | null;
  person: { name: string; email: string | null };
}

const API = "/api/finance/mail-aliases";

/** Sends the request; on failure shows why. Returns whether it worked. */
async function send(url: string, init?: RequestInit): Promise<boolean> {
  try {
    await api(url, init);
    return true;
  } catch (e) {
    showError(errorMessage(e), { title: "Mail aliases" });
    return false;
  }
}

export default function MailAliasesPage() {
  const { loading, ready } = useRequireRole(FINANCE_ROLES);
  const { data, error, reload } = useLoad<{ PersonMailAlias: Alias[] }>(ready ? API : null);
  const aliases = data?.PersonMailAlias ?? null;
  const [personEmail, setPersonEmail] = useState("");
  const [address, setAddress] = useState("");
  const [addressError, setAddressError] = useState<string>();

  if (loading || !ready) return <PageLoader />;

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isValidEmail(address)) {
      setAddressError("Invalid email format");
      return;
    }
    const done = await send(API, { method: "POST", body: JSON.stringify({ personEmail, address }) });
    if (done) {
      setPersonEmail("");
      setAddress("");
    }
  };

  return (
    <Stack>
      <Title order={2}>Mail aliases</Title>
      <Text c="dimmed">
        Extra addresses a person&apos;s receipt mail may come from. A new alias counts once you approve it, after mail from it with a passing sender check has been assigned to that person.
      </Text>
      <form onSubmit={add}>
        <Group align="flex-end">
          <TextInput required type="email" label="Person's sign-in email" value={personEmail} onChange={(e) => setPersonEmail(e.currentTarget.value)} />
          <TextInput required inputMode="email" label="Address to add" value={address} error={addressError} onChange={(e) => { setAddress(e.currentTarget.value); setAddressError(undefined); }} />
          <Button type="submit">Add</Button>
        </Group>
      </form>
      {error && <LoadError what="mail aliases" message={error} onRetry={reload} />}
      {!aliases && !error && <PageLoader minHeight="20vh" />}
      {aliases && !error && (
      <Table>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Address</Table.Th>
            <Table.Th>Person</Table.Th>
            <Table.Th>Status</Table.Th>
            <Table.Th />
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {aliases.map((a) => (
            <Table.Tr key={a.id}>
              <Table.Td>{a.address}</Table.Td>
              <Table.Td>
                {a.person.name} ({a.person.email ?? "no sign-in email"})
              </Table.Td>
              <Table.Td>{a.approvedAt ? <Badge color="green">Approved</Badge> : <Badge color="yellow">Waiting for first mail</Badge>}</Table.Td>
              <Table.Td>
                <Group gap="xs" justify="flex-end">
                  {!a.approvedAt && (
                    <Button size="xs" onClick={() => void send(`${API}/${a.id}/approve`, { method: "POST" })}>
                      Approve
                    </Button>
                  )}
                  <ConfirmButton
                    size="xs" variant="light"
                    label="Remove"
                    title="Remove this mail alias?"
                    loss={
                      <>
                        {a.approvedAt
                          ? <>Receipts emailed from <strong>{a.address}</strong> will no longer count as <strong>{a.person.name}</strong>&apos;s.</>
                          : <>This removes <strong>{a.address}</strong>, which is waiting to be approved for <strong>{a.person.name}</strong>.</>}
                        {" "}If they added it themself, they are told by email. It can be added again above, but wouldn&apos;t
                        count until it is approved{a.approvedAt ? " again" : ""}.
                      </>
                    }
                    onConfirm={() => send(`${API}/${a.id}`, { method: "DELETE" })}
                  />
                </Group>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
      )}
      {aliases?.length === 0 && !error && <Text c="dimmed">No aliases yet.</Text>}
    </Stack>
  );
}
