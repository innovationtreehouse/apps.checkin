"use client";

import { useState } from "react";
import Link from "next/link";
import { Alert, Anchor, Badge, Button, Card, Stack, Text } from "@mantine/core";
import { errorMessage, LoadError, showError, showSuccess } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { PageLoader } from "@/components/ui/PageLoader";
import type { ComplianceAnswer, PersonRow } from "./compliance";
import { AgreementResignSection } from "./AgreementResignSection";
import { BlanketStampedSection } from "./BlanketStampedSection";
import { HouseholdsSection } from "./HouseholdsSection";
import { MergeInheritedSection } from "./MergeInheritedSection";
import { PersonSection } from "./PersonSection";
import { AgreementYearModal } from "@/components/membership/AgreementYearModal";
import { PositionHoldersSection } from "./PositionHoldersSection";
import { UpcomingLapsesSection } from "./UpcomingLapsesSection";

/**
 * Membership Audit view: households out of compliance that the system did NOT
 * auto-terminate. The board follows up manually — nothing here acts on its own.
 */
export default function CompliancePage() {
  const [clearedSince, setClearedSince] = useState("");
  // Keyed by the date, so a slower answer for an earlier date never replaces the current one,
  // and the previous rows stay up (with the filter) while the next date loads.
  const { data, error, loading, retrying, reload } = useLoad<ComplianceAnswer>(
    `/api/membership-audit/compliance${clearedSince ? `?bgClearedSince=${encodeURIComponent(clearedSince)}` : ""}`,
    { keepPrevious: true },
  );
  const [requestedIds, setRequestedIds] = useState<Set<number>>(new Set());
  const [busyId, setBusyId] = useState<number | null>(null);
  const [submittedIds, setSubmittedIds] = useState<Set<number>>(new Set());

  // Record that an external background check exists for a program person and submit
  // it for two-reviewer approval. Board/lead-initiated — the subject may have no login.
  const submitBg = async (personId: number) => {
    setBusyId(personId);
    try {
      await api("/api/membership-audit/person-bg", { method: "POST", body: JSON.stringify({ personId }) });
      setSubmittedIds((s) => new Set(s).add(personId));
      showSuccess("Submitted for background-check review.");
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  // Open an individual membership agreement for one adult non-lead, for the year the Board picks.
  const [agreementFor, setAgreementFor] = useState<number | null>(null);
  const requestAgreement = async (personId: number, year: number) => {
    setBusyId(personId);
    try {
      await api("/api/membership-audit/person-agreement", { method: "POST", body: JSON.stringify({ personId, year }) });
      setRequestedIds((s) => new Set(s).add(personId));
      showSuccess("Individual agreement requested.");
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  };

  const failure = error && <LoadError what="compliance data" message={error} onRetry={reload} />;
  if (!data) return failure || <PageLoader />;

  const stale = loading || retrying;
  const households = data.households ?? [];
  const peopleNeedingBgCheck = data.peopleNeedingBgCheck ?? [];
  const peopleMissingDob = data.peopleMissingDob ?? [];
  const peopleWithDisputedCheck = data.peopleWithDisputedCheck ?? [];
  const positionHolders = data.positionHolders ?? [];
  const blanketStamped = data.blanketStamped ?? [];
  const mergeInherited = data.mergeInheritedBgChecks ?? [];
  const peopleAwaitingAgreement = data.peopleAwaitingAgreement ?? [];
  const peopleFreeTime = data.peopleFreeTimeWithoutAgreement ?? [];
  const agreementRows = peopleAwaitingAgreement.length + peopleFreeTime.length;
  const requestAction = (p: PersonRow) =>
    requestedIds.has(p.personId) ? (
      <Badge variant="light">Agreement requested</Badge>
    ) : (
      <Button size="xs" variant="light" loading={busyId === p.personId} disabled={busyId === p.personId} onClick={() => setAgreementFor(p.personId)}>
        Request individual agreement
      </Button>
    );

  return (
    <Stack>
      <AgreementYearModal
        opened={agreementFor !== null}
        onClose={() => setAgreementFor(null)}
        onConfirm={(year) => { const personId = agreementFor; setAgreementFor(null); if (personId !== null) void requestAgreement(personId, year); }}
      />
      <Card withBorder radius="md" padding="lg">
        <Text c="dimmed">
          Households out of compliance that the system did not auto-terminate. This is
          a standing list for manual board follow-up — no emails or actions are sent
          from here.
        </Text>
      </Card>

      {households.length === 0 && peopleNeedingBgCheck.length === 0 && peopleMissingDob.length === 0 && peopleWithDisputedCheck.length === 0
        && positionHolders.length === 0 && blanketStamped.length === 0 && mergeInherited.length === 0
        && agreementRows === 0 && (
        <Card withBorder radius="md" padding="xl" ta="center">
          <Text c="dimmed">Everyone is in compliance. 🎉</Text>
        </Card>
      )}

      <HouseholdsSection households={households} />

      <PersonSection
        title="Background check needed"
        description="People 18 or older in a program or holding a position whose check is not valid for the year they serve. Household checks are shown above. Warn-only — nothing is blocked. Once an external check exists, submit it below for two-reviewer approval."
        color="orange"
        people={peopleNeedingBgCheck}
        renderAction={(p) =>
          submittedIds.has(p.personId) ? (
            <Badge variant="light">Submitted for review</Badge>
          ) : (
            <Button size="xs" variant="light" loading={busyId === p.personId} disabled={busyId === p.personId} onClick={() => submitBg(p.personId)}>
              Record external check &amp; submit
            </Button>
          )
        }
      />

      {data.upcomingLapses && <UpcomingLapsesSection lapses={data.upcomingLapses} />}

      <PositionHoldersSection rows={positionHolders} />

      {/* Households cleared before a check recorded WHOSE it was, where every lead got
          stamped. Only a person holding the reports can say which one is real, so the
          list labels the evidence; correcting a date is done by hand in the database. */}
      <BlanketStampedSection
        rows={blanketStamped}
        clearedSince={clearedSince}
        onClearedSinceChange={setClearedSince}
        failure={failure}
        stale={stale}
      />

      {/* Standing, unlike the list above: every merge can add a row, and this is how the
          board spots a merge of two different people. */}
      <MergeInheritedSection rows={mergeInherited} />

      <PersonSection
        title="Background check disputed"
        description="People whose own background check was rejected, or whose rejection the Board reset or the reviewer changed and two new approvals have not yet cleared. Any household application they are in is held until it settles."
        color="red"
        people={peopleWithDisputedCheck}
      />

      <PersonSection
        title="Missing date of birth"
        description="Program-attached people and position holders with no recorded age. Confirm their date of birth before a background check can be assessed."
        color="grape"
        people={peopleMissingDob}
      />

      {agreementRows > 0 && (
        <Alert color="blue" variant="light" title="Why this list differs from the 18+ roster">
          <Text size="sm">
            The agreement lists below judge age <b>as of today</b>, because only someone who
            is already an adult can sign their own agreement — a minor cannot be bound by it.{" "}
            <Anchor component={Link} href="/membership-audit/turning-18">The 18+ roster</Anchor>{" "}
            judges age <b>as of the start of the Membership Year</b>, because that is the cohort the
            board plans the year around. Both are right for their own purpose, so the two lists
            will not match: someone who turns 18 between today and the next Membership Year start
            is listed there now, and can appear here only once they turn 18.
          </Text>
        </Alert>
      )}

      <AgreementResignSection />

      <PersonSection
        title="Individual agreement outstanding"
        description="Adults who aren't a household lead and have an individual membership agreement open and unsigned, whether it opened on its own or the Board opened it. Warn-only — nothing is blocked. They sign it themselves from their membership page."
        color="blue"
        people={peopleAwaitingAgreement}
      />

      <PersonSection
        title="Free-time check-in, no agreement"
        description="Adults in Treehouse Member households who aren't a lead, checked in outside any program this membership year, and have no individual agreement signed for their household's latest paid year or waiting for their signature. Nothing opens at the door and entry is never blocked; request an agreement here if one is owed."
        color="orange"
        people={peopleFreeTime}
        renderAction={requestAction}
      />
    </Stack>
  );
}
