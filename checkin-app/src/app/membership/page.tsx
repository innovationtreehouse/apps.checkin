"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { LoadError } from "@checkin/component-ui";
import { Alert, Anchor, Box, Button, Card, Container, Group, Stack, Text, Title } from "@mantine/core";
import { AlertBanner } from "@/components/admin/AlertBanner";
import MembershipFlowStepper from "@/components/MembershipFlowStepper";
import { useConfirmNav } from "@/components/UnsavedChangesProvider";
import { PageLoader } from "@/components/ui/PageLoader";
import { membershipYearLabel } from "@/lib/programYear";
import { useMembershipPage } from "./useMembershipPage";
import IntakePanel from "./IntakePanel";
import ExternalActionPanel from "./ExternalActionPanel";
import PaymentPanel from "./PaymentPanel";
import KeyVolunteerAgreementPanel from "./KeyVolunteerAgreementPanel";
import BackgroundChecksPanel from "./BackgroundChecksPanel";
import { NO_ADULT_LEAD_REFUSAL } from "@/lib/household/adultLead";
import { STAFF_APPLICATION_REFUSAL } from "@/lib/household/treehouseAccount";
import { isOrgAccount } from "@/lib/orgAccount";

export default function MembershipPage() {
  const {
    session, sessionStatus, state, loading, loadError, saving, setSaving, message, warnings, fieldErrors, clearErr, form, saveLocked,
    load, startApplication, save, submit, startSigning, renew, openRenewal, payment,
  } = useMembershipPage();
  const confirmNav = useConfirmNav();
  const router = useRouter();

  if (sessionStatus === "loading" || (loading && sessionStatus === "authenticated")) {
    return <PageLoader />;
  }

  if (!session?.user) {
    return (
      <Container size="xs" py="xl">
        <Card withBorder radius="md" padding="xl" ta="center">
          <Title order={1}>Join the Treehouse</Title>
          <Text c="dimmed" my="md">Please sign in to start your membership application.</Text>
          <Button component={Link} href="/">Go to sign in</Button>
        </Card>
      </Container>
    );
  }

  if (state === null) {
    return (
      <Container size="xs" py="xl">
        <LoadError what="your membership" message={loadError ?? ""} onRetry={load} />
      </Container>
    );
  }

  const inStatus = state?.process?.status ?? null;
  const isIntake = inStatus === "INTAKE";
  const isActive = state?.membershipStatus === "ACTIVE";
  // A revoked or lapsed household's open renewal restores its membership once paid.
  const isLapsed = state?.membershipStatus === "REVOKED" || !!state?.membershipLapsed;
  const isRenewal = state?.process?.kind === "RENEWAL";
  // A lead with no age on file may start: the application form asks for it.
  const primary = state?.primaryParent;
  const ownAgeUnknown = !!primary && !primary.dob && !primary.over25;
  // Steps whose every action is the lead's — household details, contract signing,
  // membership fee and checkout. Each backing route refuses a
  // non-lead, so rendering the controls for one would only produce a 403.
  const isLeadOnlyStep = isIntake || inStatus === "PENDING_EXTERNAL_ACTION" || inStatus === "PENDING_PAYMENT";

  return (
    <Container size="lg" pb="md">
      <Group justify="space-between" align="center" wrap="wrap" mb="lg">
        <Title order={1}>Treehouse Membership</Title>
        <Button component={Link} href="/" variant="default" onNavigate={(e) => { if (!confirmNav(() => router.push("/"))) e.preventDefault(); }}>← Home</Button>
      </Group>

      {loadError && <LoadError what="your membership" message={loadError} onRetry={load} />}

      {/* Intake echoes `message` in a section-local Alert next to its buttons
          (long card), so suppress the top banner there to avoid a duplicate. */}
      <AlertBanner message={isIntake ? undefined : message?.text} tone={message?.tone} mb="lg" />

      {warnings.length > 0 && (
        <Alert color="yellow" mb="lg" title="Saved — with a couple of things to know">
          <Stack gap="xs">
            {warnings.map((w, i) => <Text key={i} size="sm">{w}</Text>)}
          </Stack>
        </Alert>
      )}

      <KeyVolunteerAgreementPanel />

      {/* Your own agreement, not your household's: shown until signed, and it blocks nothing. */}
      {state?.personAgreement && (
        <Alert color="yellow" variant="light" mb="lg" maw={640} title={state.personAgreement.membershipYear == null
          ? "Your individual membership agreement is unsigned"
          : `Your ${membershipYearLabel(state.personAgreement.membershipYear)} individual membership agreement is unsigned`}>
          <Text size="sm" mb="md">
            You sign your own membership agreement rather than being covered by your
            household&apos;s. Nothing is blocked while it&apos;s unsigned, but this stays here
            until you sign. Have your insurance details handy — the agreement asks for your
            provider and policy number.
          </Text>
          <Button disabled={saving} loading={saving} onClick={startSigning}>
            {state.personAgreement.started ? "Resume signing →" : "Sign your agreement →"}
          </Button>
        </Alert>
      )}

      {/* The household's re-sign of a newly adopted agreement: a lead signs it, and it blocks nothing. */}
      {state?.householdResign && state.isLead && (
        <Alert color="yellow" variant="light" mb="lg" maw={640} title="The membership agreement has changed">
          <Text size="sm" mb="md">
            The Board adopted a new version of the membership agreement and asked households to sign it now,
            rather than at renewal. One household lead signs for the household. Your membership carries on
            while it&apos;s unsigned.
          </Text>
          <Button disabled={saving} loading={saving} onClick={startSigning}>
            {state.householdResign.started ? "Resume signing →" : "Sign the new version →"}
          </Button>
        </Alert>
      )}

      {state?.ownBackgroundCheck && <BackgroundChecksPanel selfId={session.user.id} ownCheck={state.ownBackgroundCheck} onMarked={load} />}

      {!state?.process ? (
        isActive && state.mayOpenRenewal ? (
          <Card withBorder radius="md" padding="xl" maw={640}>
            <Title order={2}>Renew your membership</Title>
            <Text c="dimmed" my="md">
              Your household membership is due for renewal. Start the renewal here, then confirm
              it and pay as usual.
            </Text>
            <Button disabled={saving} loading={saving} onClick={openRenewal}>Renew</Button>
          </Card>
        ) : isActive && state.renewalNotOpenNotice ? (
          <Card withBorder radius="md" padding="xl" maw={640}>
            <Title order={2}>Your membership has lapsed</Title>
            <Text c="dimmed" mt="sm">{state.renewalNotOpenNotice}</Text>
          </Card>
        ) : isActive && isLapsed && !state.isLead ? (
          <Card withBorder radius="md" padding="xl" maw={640}>
            <Title order={2}>Your membership has lapsed</Title>
            <Text c="dimmed" mt="sm">
              Your household lead can renew it here. Once the renewal is confirmed and paid, your
              membership is restored.
            </Text>
          </Card>
        ) : isActive ? (
          <Card withBorder radius="md" padding="xl">
            <Title order={2}>You&apos;re a Treehouse Member 🎉</Title>
            <Text c="dimmed" mt="sm">Your household membership is active. Thank you for being part of the Treehouse!</Text>
          </Card>
        ) : (
          <Card withBorder radius="md" padding="xl" maw={640}>
            <Title order={2}>Become a Treehouse Member</Title>
            <Text c="dimmed" my="md">
              Membership is for your whole household. We&apos;ll collect some information about your
              family, then walk you through signing a contract, a background check, and payment. You
              can stop and resume anytime.
            </Text>
            {isOrgAccount({ email: session.user.email }) ? (
              <Text c="dimmed">{STAFF_APPLICATION_REFUSAL}</Text>
            ) : state?.hasAdultLead === false && !ownAgeUnknown ? (
              <Text c="dimmed">{NO_ADULT_LEAD_REFUSAL}</Text>
            ) : state?.isLead ? (
              <Button disabled={saving} loading={saving} onClick={startApplication}>Start application</Button>
            ) : (
              <Text c="dimmed">Only a household lead can start the membership application. Ask your household&apos;s lead to begin.</Text>
            )}
          </Card>
        )
      ) : isRenewal && inStatus === "PENDING_RENEWAL" && !state.isLead ? (
        <Card withBorder radius="md" padding="xl" maw={640}>
          <Title order={2}>{isLapsed ? "Your membership has lapsed" : "Your household is up for renewal"}</Title>
          <Text c="dimmed" mt="sm">
            Your household lead will confirm the renewal — nothing for you to do right now.{" "}
            {isLapsed
              ? "Once it's confirmed and paid, your membership is restored."
              : "Your membership stays active in the meantime."}
          </Text>
        </Card>
      ) : isRenewal && inStatus === "PENDING_RENEWAL" ? (
        <Card withBorder radius="md" padding="xl" maw={640}>
          <Title order={2}>{isLapsed ? "Your membership has lapsed" : "Time to renew"}</Title>
          <Text c="dimmed" my="md">
            {isLapsed
              ? "Your household's renewal is still open — confirm below and pay to restore your membership for the year."
              : "Your household membership is up for renewal. You're still an active member — confirm below to continue for another year."}{" "}
            You&apos;ll sign a fresh membership agreement; a new background check is only needed if
            your previous one has expired.
          </Text>
          <Text c="dimmed" mb="md">
            Did anything change — new household members, address, phone, or email?{" "}
            <Anchor component={Link} href="/my-household">Update your household details first</Anchor>.
          </Text>
          <Button disabled={saving} loading={saving} onClick={renew}>Renew now</Button>
        </Card>
      ) : isRenewal && inStatus === "RENEWAL_PENDING_BG" ? (
        <Card withBorder radius="md" padding="xl" maw={640}>
          <Title order={2}>Renewal in progress</Title>
          <Text c="dimmed" mt="md">
            We&apos;re re-confirming your household&apos;s background check (the previous one has
            expired). You&apos;ll be able to pay once that&apos;s done.{" "}
            {isLapsed ? "Paying restores your membership." : "Your membership stays active in the meantime."}
          </Text>
        </Card>
      ) : (
        <Group align="flex-start" gap="xl" wrap="wrap">
          {/* Renewals ride the same stepper as new applications — same phases, same
              progress, whether the background check is valid, expired, or first-time. */}
          <Box style={{ flex: "0 1 auto", maxWidth: "100%", overflowX: "auto" }}>
            <MembershipFlowStepper currentStatus={inStatus} />
          </Box>

          <Box style={{ flex: "1 1 420px", minWidth: "min(320px, 100%)" }}>
            {!state.isLead && isLeadOnlyStep ? (
              <Card withBorder radius="md" padding="lg">
                <Title order={2} mb="sm">Membership application in progress</Title>
                <Text c="dimmed">
                  Your household&apos;s membership application is in progress. Your household lead
                  will complete it — nothing for you to do right now.
                </Text>
              </Card>
            ) : isIntake ? (
              <IntakePanel form={form} fieldErrors={fieldErrors} clearErr={clearErr} message={message} saving={saving} locked={saveLocked} onSave={save} onSubmit={submit} />
            ) : inStatus === "PENDING_EXTERNAL_ACTION" ? (
              <ExternalActionPanel external={state.external} isRenewal={isRenewal} lapsed={isLapsed} saving={saving} onSign={startSigning} onRefresh={load} />
            ) : inStatus === "PENDING_PAYMENT" ? (
              <PaymentPanel processId={state.process.id} bgCleared={!!state.external?.bgCleared} saving={saving} setSaving={setSaving} controls={payment} />
            ) : inStatus === "PENDING_BG_CLEARANCE" ? (
              <Card withBorder radius="md" padding="lg">
                <Title order={2} mb="sm">Payment received 🎉</Title>
                <Text c="dimmed">
                  Thanks — your membership fee is paid. We&apos;re just finishing your background check. Your
                  membership activates automatically the moment it clears, and we&apos;ll email you
                  then. Nothing else to do.
                </Text>
              </Card>
            ) : inStatus === "PENDING_REFUND" ? (
              <Card withBorder radius="md" padding="lg">
                <Title order={2} mb="sm">Refund owed</Title>
                <Text c="dimmed">
                  The Board is refunding your membership payment. Nothing else to do. Contact the Board
                  with any questions.
                </Text>
              </Card>
            ) : (
              <Card withBorder radius="md" padding="xl">
                <Title order={2}>Application in progress</Title>
                <Text c="dimmed" mt="sm">
                  Your information is in. Follow the steps on the left — the next stages (background
                  check and payment) will appear here as they open.
                </Text>
              </Card>
            )}
          </Box>
        </Group>
      )}
    </Container>
  );
}
