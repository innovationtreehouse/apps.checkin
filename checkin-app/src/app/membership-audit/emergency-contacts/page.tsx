"use client";

import { useState } from "react";
import { Badge, Button, Card, Group, Paper, Stack, Text } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { AdminEditHouseholdModal } from "@/components/admin/AdminEditHouseholdModal";
import { useLoad } from "@/lib/api";
import { formatPhone } from "@/lib/phone";

import { PageLoader } from "@/components/ui/PageLoader";
type Lead = { id: number; name: string | null; phone: string | null; email: string | null };
type Contact = { id: number; name: string; isPhoneMissing: boolean; memberName: string | null };
type Household = { id: number; name: string | null; leads: Lead[]; contacts: Contact[] };

/** Why a contact on file isn't valid. A member can't be the contact, so that comes before any missing detail. */
function whyInvalid({ name, isPhoneMissing, memberName }: Contact): string {
  if (memberName) {
    return !name || name.toLowerCase() === memberName.toLowerCase()
      ? `${memberName} is now a member of the household.`
      : `${name} is now a member of the household (${memberName}).`;
  }
  const missing = [!name && "name", isPhoneMissing && "phone number"].filter(Boolean).join(" or ");
  return `${name || "A contact"} has no ${missing}.`;
}

/**
 * Membership Audit view: households that need a valid emergency contact and have
 * none, and why. Each row links to the admin household editor to fix it.
 */
export default function MissingEmergencyContactsPage() {
  const { data, error, reload } = useLoad<{ households?: Household[] }>("/api/membership-audit/households-missing-contact");
  const [editHouseholdId, setEditHouseholdId] = useState<number | null>(null);

  if (error) return <LoadError what="households missing a contact" message={error} onRetry={reload} />;
  if (!data) return <PageLoader />;

  const households = data.households ?? [];

  return (
    <Stack>
      <Card withBorder radius="md" padding="lg">
        <Text c="dimmed">
          Households with no valid emergency contact that are active members, have submitted
          an application that is still open, or have someone in a program that hasn&apos;t
          finished. Denied households are left out. Each card says why the household has no
          valid contact. Open the household to add or fix one.
        </Text>
      </Card>

      {households.length === 0 ? (
        <Card withBorder radius="md" padding="xl" ta="center">
          <Text c="dimmed">Every active household, every household with a submitted application open, and every household with someone in an unfinished program has a valid emergency contact. 🎉</Text>
        </Card>
      ) : (
        <Stack gap="sm">
          {households.map((h) => (
            <Card key={h.id} withBorder radius="md" padding="lg">
              <Group justify="space-between" wrap="wrap" mb="xs">
                <Group gap="xs">
                  <Text fw={600} fz="lg">{h.name || `Household #${h.id}`}</Text>
                  <Badge color="red" variant="light">No valid emergency contact</Badge>
                </Group>
                <Button size="xs" fz={15} variant="light" onClick={() => setEditHouseholdId(h.id)}>
                  Edit household
                </Button>
              </Group>
              <Stack gap={0} mb="xs">
                {h.contacts.length === 0 && <Text size="sm">No emergency contact on file.</Text>}
                {h.contacts.map((c) => <Text key={c.id} size="sm">{whyInvalid(c)}</Text>)}
              </Stack>
              <Text size="sm" c="dimmed" mb="xs">Household Leads:</Text>
              {h.leads.length > 0 ? (
                <Stack gap="xs">
                  {h.leads.map((l) => (
                    <Paper key={l.id} withBorder radius="sm" p="xs">
                      <Text fw={500}>{l.name || l.email || `Person #${l.id}`}</Text>
                      <Text size="sm" c="dimmed">Phone: {l.phone ? formatPhone(l.phone) : "Not provided"}</Text>
                      {l.email && <Text size="sm" c="dimmed">Email: {l.email}</Text>}
                    </Paper>
                  ))}
                </Stack>
              ) : (
                <Text size="sm" c="red">No designated leads found.</Text>
              )}
            </Card>
          ))}
        </Stack>
      )}

      <AdminEditHouseholdModal
        householdId={editHouseholdId}
        opened={editHouseholdId !== null}
        onClose={() => setEditHouseholdId(null)}
        onSaved={reload}
      />
    </Stack>
  );
}
