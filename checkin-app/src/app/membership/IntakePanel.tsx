"use client";

import { Alert, Button, Card, Checkbox, Fieldset, Group, SimpleGrid, Stack, Text, TextInput, Title } from "@mantine/core";
import type { AlertTone } from "@/components/admin/AlertBanner";
import AddressForm from "@/components/membership/AddressForm";
import EmergencyContactForm from "@/components/membership/EmergencyContactForm";
import ChildrenListForm from "@/components/membership/ChildrenListForm";
import IntakeEmailInput from "@/components/membership/IntakeEmailInput";
import { blankPerson, type MembershipForm, type PersonFields } from "./membershipForm";

type ChildField = Exclude<keyof PersonFields, "over25">;

/** The INTAKE step: household, guardians and children, with save and submit. */
export default function IntakePanel({ form, fieldErrors, clearErr, message, saving, locked, onSave, onSubmit }: {
  form: MembershipForm;
  fieldErrors: Record<string, string>;
  clearErr: (key: string) => void;
  message: { text: string; tone: AlertTone } | undefined;
  saving: boolean;
  locked: boolean;
  onSave: () => void;
  onSubmit: () => void;
}) {
  const { values: { address, emName, emPhone, emEmail, primary, hasSecondary, secondary, children } } = form;
  const { setAddress, setEmName, setEmPhone, setEmEmail, setPrimary, setHasSecondary, setSecondary, setChildren } = form;

  const addChild = () => setChildren((c) => [...c, { ...blankPerson }]);
  const updateChild = (i: number, field: ChildField, value: string) => {
    setChildren((c) => c.map((child, idx) => (idx === i ? { ...child, [field]: value } : child)));
    if (field === "name") clearErr("childNames");
  };
  const removeChild = (i: number) => {
    setChildren((c) => c.filter((_, idx) => idx !== i));
    clearErr("childNames");
  };

  return (
    <Card withBorder radius="md" padding="lg">
      <Stack gap="lg">
        {/* A save reloads the form from the server, so typing during one would be lost. */}
        <Fieldset variant="unstyled" m={0} disabled={saving}>
          <Stack gap="lg">
            <section>
              <Title order={2} mb="sm">Your household</Title>
              <AddressForm
                address={address}
                onChange={setAddress}
                errors={{ line1: fieldErrors.address, city: fieldErrors.addrCity, state: fieldErrors.addrState, postalCode: fieldErrors.addrZip }}
                onErrorClear={(f) => clearErr(f === "line1" ? "address" : f === "city" ? "addrCity" : f === "state" ? "addrState" : "addrZip")}
              />
              <EmergencyContactForm
                emName={emName} setEmName={setEmName}
                emPhone={emPhone} setEmPhone={setEmPhone}
                emEmail={emEmail} setEmEmail={setEmEmail}
                errors={fieldErrors}
                clearErr={clearErr}
              />
            </section>

            <section>
              <Title order={2} mb="sm">Primary parent / guardian</Title>
              <TextInput label="Full name" description="Printed on name badges exactly as typed — please double-check the spelling." value={primary.name} error={fieldErrors.primaryName} onChange={(e) => { const name = e.currentTarget.value; setPrimary((p) => ({ ...p, name })); clearErr("primaryName"); }} />
              <Checkbox
                mt="md"
                label="Individual is over 25"
                checked={primary.over25}
                onChange={(e) => { const over25 = e.currentTarget.checked; setPrimary((p) => ({ ...p, over25, dob: over25 ? "" : p.dob })); clearErr("primaryAge"); }}
              />
              <SimpleGrid cols={{ base: 1, sm: 2 }} mt="md">
                {!primary.over25 && (
                  <TextInput type="date" label="Date of birth" value={primary.dob} error={fieldErrors.primaryAge} onChange={(e) => { const dob = e.currentTarget.value; setPrimary((p) => ({ ...p, dob })); clearErr("primaryAge"); }} />
                )}
                <TextInput label="Allergies (optional)" value={primary.allergies} onChange={(e) => { const allergies = e.currentTarget.value; setPrimary((p) => ({ ...p, allergies })); }} />
              </SimpleGrid>
            </section>

            <section>
              <Checkbox
                checked={hasSecondary}
                onChange={(e) => setHasSecondary(e.currentTarget.checked)}
                label="Add a second parent / guardian"
              />
              {hasSecondary && (
                <Stack mt="sm">
                  <TextInput label="Full name" description="Printed on name badges exactly as typed — please double-check the spelling." value={secondary.name} error={fieldErrors.secondaryName} onChange={(e) => { const name = e.currentTarget.value; setSecondary((p) => ({ ...p, name })); clearErr("secondaryName"); }} />
                  <Checkbox
                    label="Individual is over 25"
                    checked={secondary.over25}
                    onChange={(e) => { const over25 = e.currentTarget.checked; setSecondary((p) => ({ ...p, over25, dob: over25 ? "" : p.dob })); clearErr("secondaryAge"); }}
                  />
                  <SimpleGrid cols={{ base: 1, sm: 2 }}>
                    <IntakeEmailInput saved={!!secondary.id} value={secondary.email} onChange={(email) => setSecondary((p) => ({ ...p, email }))} />
                    {!secondary.over25 && (
                      <TextInput type="date" label="Date of birth" value={secondary.dob} error={fieldErrors.secondaryAge} onChange={(e) => { const dob = e.currentTarget.value; setSecondary((p) => ({ ...p, dob })); clearErr("secondaryAge"); }} />
                    )}
                  </SimpleGrid>
                  <TextInput label="Allergies (optional)" value={secondary.allergies} onChange={(e) => { const allergies = e.currentTarget.value; setSecondary((p) => ({ ...p, allergies })); }} />
                </Stack>
              )}
            </section>

            <ChildrenListForm items={children} onAdd={addChild} onUpdate={updateChild} onRemove={removeChild} />
            {fieldErrors.childNames && <Text c="red" size="sm">{fieldErrors.childNames}</Text>}
            {fieldErrors.childAges && <Text c="red" size="sm">{fieldErrors.childAges}</Text>}
          </Stack>
        </Fieldset>

        {/* Local echo of the page-top banner: intake is a long card, so
            the top AlertBanner posts off-screen next to these buttons. */}
        {message && (
          <Alert color={message.tone === "error" ? "red" : "treehouseGreen"} variant="light">
            {message.text}
          </Alert>
        )}

        <Group gap="md" wrap="wrap">
          <Button variant="default" disabled={saving || locked} loading={saving} onClick={onSave}>Save progress</Button>
          <Button disabled={saving || locked} loading={saving} onClick={onSubmit}>Submit &amp; continue</Button>
        </Group>
      </Stack>
    </Card>
  );
}
