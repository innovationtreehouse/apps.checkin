"use client";

import { Badge, Button, Group, List, Stack, Table, Text, Tooltip } from '@mantine/core';
import { sharesHousehold } from '@/lib/conflictOfInterest';
import { isOrgAccount } from '@/lib/orgAccount';
import { formatDateOnly } from '@/lib/time';
import { membershipYearLabel } from '@/lib/programYear';
import { isMembershipLapsed } from '@/lib/membership/lapsed';
import { applicationStepRefusal, renewalProductMissingMessage } from '@/lib/membership/grantRefusals';
import { EFFECT_VERB, householdName, type GrantEffect, type GrantYear, type Household, type PendingGrant } from './households';

const effectFor = (awaitingPayment: boolean, status?: string): GrantEffect =>
  awaitingPayment ? "grant" : status === "ACTIVE" ? "openRenewal" : "openApplication";

// Why the server would refuse this click, so the control is shown disabled with it.
// A reactivation is offered only where no open application stops it.
const refusalFor = (effect: GrantEffect, applicationStep: string | null | undefined, renewalProductMissing: string | null | undefined): string | null =>
  effect === "reactivate" ? null
    : applicationStep ? applicationStepRefusal(applicationStep)
    : effect === "openRenewal" && renewalProductMissing ? renewalProductMissingMessage(renewalProductMissing)
      : null;

// Every date this renders (memberSince, validUntil, bgValidUntil) is a calendar
// date at UTC midnight, so it must be read UTC-pinned or it shows the day before.
const fmtDate = (s?: string | null) =>
  s ? formatDateOnly(s, { year: "numeric", month: "short", day: "numeric" }) : "—";

export type HouseholdRowActions = {
  meHouseholdId: number | null | undefined;
  isBoard: boolean;
  today: Date;
  formatDate: (date: string) => string;
  yearInProgress: GrantYear | undefined;
  comingYear: GrantYear | undefined;
  renewalProductMissing: string | null | undefined;
  navigate: (href: string) => void;
  onEdit: (householdId: number) => void;
  onRevoke: (householdId: number, lapsed: boolean) => void;
  onSetDenied: (householdId: number, deny: boolean) => void;
  onOpenGrant: (householdId: number, pending: PendingGrant) => void;
};

export function HouseholdRow({
  household, meHouseholdId, isBoard, today, formatDate, yearInProgress, comingYear,
  renewalProductMissing, navigate, onEdit, onRevoke, onSetDenied, onOpenGrant,
}: HouseholdRowActions & { household: Household }) {
  const status = household.orgMembership?.status;
  const archived = !!household.archivedAt;
  // A household with no membership row is NONE, the status the server reads for it.
  const expectedStatus = status ?? "NONE";
  const hasActiveMembership = status === "ACTIVE";
  const lapsed = isMembershipLapsed(household.validUntil, today);
  const isDenied = status === "DENIED";
  const hasBoardMember = household.householdMembers?.some((p) => p.isBoardMember) ?? false;
  // Conflict of interest: no actor may grant, revoke, deny or restore their own
  // household. Mirrors the server guard; disabled state is UX only.
  const ownHouseholdConflict = sharesHousehold(meHouseholdId, household.id);
  const ownHouseholdTitle = "You can't change your own household's membership — someone outside your household must.";
  const hasBrokenEmail = household.householdMembers?.some((p) => p.emailUndeliverableAt) ?? false;
  // Staff households aren't program families: block adding participants and
  // granting membership. Revoke stays allowed.
  const isStaffHousehold = household.householdMembers?.some((p) => isOrgAccount({ email: p.email })) ?? false;
  const settledForComingYear = household.settledForComingYear === true;
  const awaitingPayment = household.awaitingPayment === true;
  // Unpaid for the live year, which the grant opens a renewal for. Inside the renewal
  // window the live year is the coming one, which the coming-year control handles.
  const unpaidForLiveYear = !comingYear && lapsed;
  // Only the Board reactivates; the server refuses anyone else.
  const reactivatesInProgress = !!yearInProgress && household.reactivatesYear === yearInProgress.year;
  const reactivatesComing = !!comingYear && household.reactivatesYear === comingYear.year;
  // With the coming year completed, the year in progress has a control only to pay its own application.
  const offersInProgress = !!yearInProgress && (!reactivatesComing || awaitingPayment) && (isBoard || (!awaitingPayment && !reactivatesInProgress)) &&
    (!hasActiveMembership || (!isStaffHousehold && (awaitingPayment || unpaidForLiveYear)));
  const inProgressEffect = reactivatesInProgress ? "reactivate" : effectFor(awaitingPayment, status);
  const opensApplication = offersInProgress && inProgressEffect === "openApplication";
  // Inside the renewal window only. One control per year: a household set for the coming
  // year shows that, unless an application for it can still be opened.
  const showComing = !!comingYear && isBoard && !isDenied && !isStaffHousehold && !ownHouseholdConflict &&
    (awaitingPayment || reactivatesComing || (settledForComingYear && !(opensApplication && !household.applicationStep)));
  const showGrantInProgress = offersInProgress && !(opensApplication && showComing);
  // A joining application opens for the coming year inside the renewal window. A renewal
  // is offered here only outside it, so its year is the one in progress.
  const controlYear = opensApplication && comingYear ? comingYear : yearInProgress;
  const inProgressRefusal = refusalFor(inProgressEffect, household.applicationStep, renewalProductMissing);

  return (
    <Table.Tr>
      <Table.Td>
        <Group gap="xs" wrap="nowrap">
          <Text
            fw={600}
            c="blue"
            style={{ cursor: "pointer" }}
            onClick={() => navigate(`/membership-ops/households/${household.id}`)}
          >
            {householdName(household)}
          </Text>
          {archived && (
            <Badge color="gray" variant="filled" size="sm">Archived</Badge>
          )}
          {hasBrokenEmail && (
            <Tooltip label="A household member's email is undeliverable — update their address">
              <Badge color="red" variant="filled" size="sm" style={{ cursor: "default" }}>
                ✉ Broken email
              </Badge>
            </Tooltip>
          )}
          {household.notRenewing && (
            <Badge color="gray" variant="light" size="sm">
              Not renewing {membershipYearLabel(household.notRenewing.year)} · said {formatDate(household.notRenewing.since)}
            </Badge>
          )}
        </Group>
      </Table.Td>
      <Table.Td>
        {household.householdMembers && household.householdMembers.length > 0 ? (
          <List size="sm">
            {household.householdMembers.map((p) => (
              <List.Item key={p.id}>
                {p.name || p.email}
                {p.emailUndeliverableAt && (
                  <Tooltip label="This email bounced or was marked spam — undeliverable">
                    <Text span c="red" fw={700} ml={4}>✉ undeliverable</Text>
                  </Tooltip>
                )}
              </List.Item>
            ))}
          </List>
        ) : (
          <Text size="sm" c="dimmed" fs="italic">Empty</Text>
        )}
      </Table.Td>
      <Table.Td>
        {isDenied ? (
          <Text c="red" fw={700}>Denied</Text>
        ) : hasActiveMembership && lapsed ? (
          <Tooltip label="Active, but no membership fee for the current membership year is recorded here">
            <Text c="orange" fw={700} style={{ cursor: "default" }}>Lapsed</Text>
          </Tooltip>
        ) : hasActiveMembership ? (
          <Text c="green" fw={700}>Yes</Text>
        ) : (
          <Text c="dimmed">No</Text>
        )}
      </Table.Td>
      <Table.Td>{fmtDate(household.orgMembership?.memberSince)}</Table.Td>
      <Table.Td>
        <Text c={lapsed ? "red" : undefined} fw={lapsed ? 700 : undefined}>
          {fmtDate(household.validUntil)}
        </Text>
      </Table.Td>
      <Table.Td>{fmtDate(household.bgValidUntil)}</Table.Td>
      <Table.Td>
        {archived ? (
          // An archived household refuses every change; its page offers Unarchive.
          <Button
            size="xs" fz={15}
            variant="light"
            onClick={() => navigate(`/membership-ops/households/${household.id}`)}
          >
            Open to unarchive
          </Button>
        ) : (
        <Stack gap="xs" align="flex-start">
        <Group gap="xs" wrap="nowrap">
          <Button
            size="xs" fz={15}
            variant="light"
            onClick={() => onEdit(household.id)}
          >
            Edit Info
          </Button>
          <Button
            size="xs" fz={15}
            variant="light"
            disabled={isStaffHousehold}
            title={isStaffHousehold ? "Staff households can't add people." : undefined}
            onClick={() => navigate(`/membership-ops/people/new?householdId=${household.id}`)}
          >
            + Add Person
          </Button>
        </Group>
        <Group gap="xs" wrap="nowrap">
          {isDenied ? (
            <Button
              size="xs" fz={15}
              variant="light"
              color="blue"
              disabled={ownHouseholdConflict}
              title={ownHouseholdConflict ? ownHouseholdTitle : undefined}
              onClick={() => onSetDenied(household.id, false)}
            >
              Restore Access
            </Button>
          ) : (
            <>
              {hasActiveMembership && <Button
                size="xs" fz={15}
                variant="light"
                color="red"
                disabled={ownHouseholdConflict}
                title={ownHouseholdConflict ? ownHouseholdTitle : undefined}
                onClick={() => onRevoke(household.id, lapsed)}
              >
                Revoke Membership
              </Button>}
              {showGrantInProgress && controlYear && <Button
                size="xs" fz={15}
                variant="light"
                color="treehouseGreen"
                disabled={ownHouseholdConflict || isStaffHousehold || inProgressRefusal !== null}
                title={
                  isStaffHousehold
                    ? "Staff households can't be granted membership."
                    : ownHouseholdConflict
                      ? ownHouseholdTitle
                      : inProgressRefusal ?? undefined
                }
                onClick={() => onOpenGrant(household.id, { effect: inProgressEffect, year: controlYear, expectedStatus, appliedFor: household.awaitingPaymentYear, lastRevoke: household.lastRevoke })}
              >
                {EFFECT_VERB[inProgressEffect]} {controlYear.label}
              </Button>}
              <Button
                size="xs" fz={15}
                variant="outline"
                color="red"
                disabled={hasBoardMember || ownHouseholdConflict}
                title={hasBoardMember ? "Remove the board role before denying membership" : ownHouseholdConflict ? ownHouseholdTitle : undefined}
                onClick={() => onSetDenied(household.id, true)}
              >
                Deny Membership
              </Button>
            </>
          )}
        </Group>
        {/* A settled live year shows as a disabled
            confirmation; an application awaiting payment, or a revoked household that
            completed only that year, shows it live. */}
        {showComing && (
          <Button
            size="xs" fz={15}
            variant="light"
            disabled={!reactivatesComing && settledForComingYear}
            title={!reactivatesComing && settledForComingYear ? "This household is already set for this year." : undefined}
            onClick={() => onOpenGrant(household.id, { effect: reactivatesComing ? "reactivate" : "grant", year: comingYear, expectedStatus, appliedFor: household.awaitingPaymentYear, lastRevoke: household.lastRevoke })}
          >
            {reactivatesComing ? EFFECT_VERB.reactivate : settledForComingYear ? "Granted" : "Grant"} {comingYear.label}
          </Button>
        )}
        </Stack>
        )}
      </Table.Td>
    </Table.Tr>
  );
}
