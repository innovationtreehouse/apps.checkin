"use client";

import { Alert, Anchor, Button, Card, Group, Text } from "@mantine/core";
import { StatusFilterBadge } from "@/components/StatusFilter";
import {
  NOT_RENEWING, applicationsFor, approvals, awaitingBg, cancelRefusal, closable, dismissable, heldRejectionRefusal, householdCheckStarted,
  kindLabel, leadsOf, processLabel, refundable, releasable, releaseRefusal, resetRefusal, reviewRejection, reviewsFor, signatureCancellable, statusColor, statusLabel,
  waitingOnCheckReview, wrongPersonCloseRefusal, type ProcessRow,
} from "./applicationRows";
import {
  confirmArchive, confirmCancelSignature, confirmCloseWrongPerson, confirmDismiss, confirmMarkLead, confirmRelease, confirmReopenWrongPerson,
  confirmResetReview,
} from "./applicationConfirms";

export interface ApplicationActions {
  act: (processId: number, action: string) => void;
  cancelSignature: (processId: number, reason: string) => void;
  resetReview: (processId: number, reason: string, wrongPerson: boolean) => void;
  releaseApplication: (processId: number, reason: string) => void;
  closeWrongPerson: (processId: number, reason: string) => void;
  reopenWrongPerson: (processId: number, reason: string) => void;
  archive: (processId: number) => void;
  unarchive: (processId: number) => void;
  markLeadCheckStarted: (processId: number, personId: number) => void;
  dismissReview: (processId: number, reason: string) => void;
  handleCertify: (processId: number) => void;
  handleRefund: (processId: number) => void;
}

const REJECTION_TITLES = {
  waiting: "🚨 One reviewer rejected this check. Waiting for a second reviewer.",
  split: "🚨 Reviewers disagree about this check. It needs a Board reset.",
  decided: "🚨 Two reviewers rejected this check, so their check date has ended.",
  none: "🚨 Blocked at background review — needs board attention.",
} as const;

export const applicationAnchor = (id: number) => `application-${id}`;

/** A link from another page to one application's card on this board. */
export const applicationHref = (id: number) => `/membership-ops/applications#${applicationAnchor(id)}`;

/** The application a link's hash names, or null. */
export function linkedApplicationId(hash: string): number | null {
  const match = /^#application-(\d+)$/.exec(hash);
  return match ? Number(match[1]) : null;
}

function JumpLink({ id, onJump }: { id: number; onJump: (id: number) => void }) {
  return (
    <Anchor href={`#${applicationAnchor(id)}`} onClick={(e) => { e.preventDefault(); onJump(id); }}>
      #{id}
    </Anchor>
  );
}

// The household card's line naming each check review it waits on.
function CheckReviewWait({ r, rows, onJump }: { r: ProcessRow; rows: readonly ProcessRow[]; onJump: (id: number) => void }) {
  return reviewsFor(r, rows).map((p) => (
    <Text key={p.id} size="sm" c="dimmed" mt="md">
      {p.subjectPerson ? (
        <>Background check — waiting on {p.subjectPerson.name || `Person #${p.subjectPerson.id}`}&apos;s review, <JumpLink id={p.id} onJump={onJump} /> ({approvals(p)} of 2 approvals).</>
      ) : (
        <>Background check — waiting on a reviewer to name the person, <JumpLink id={p.id} onJump={onJump} />.</>
      )}
    </Text>
  ));
}

// The check review card's line naming each household application it counts toward.
function CountsToward({ r, rows, onJump }: { r: ProcessRow; rows: readonly ProcessRow[]; onJump: (id: number) => void }) {
  const applications = applicationsFor(r, rows);
  if (applications.length === 0) return null;
  return (
    <Text size="sm" mt={4}>
      For:{" "}
      {applications.map((h, i) => (
        <span key={h.id}>
          {i > 0 && "; "}
          {kindLabel(h.kind)}, {processLabel(h)}, <JumpLink id={h.id} onJump={onJump} />
        </span>
      ))}
    </Text>
  );
}

export function ApplicationCard({ r, rows, isBoardMember, busy, ownHousehold, active, toggle, showArchived, reopenRefusal, highlighted, onJump, actions }: {
  r: ProcessRow;
  rows: readonly ProcessRow[];
  isBoardMember: boolean;
  busy: boolean;
  ownHousehold: boolean;
  active: string | null;
  toggle: (value: string) => void;
  showArchived: boolean;
  reopenRefusal: string | null;
  highlighted: boolean;
  onJump: (id: number) => void;
  actions: ApplicationActions;
}) {
  const wrongPersonBar = wrongPersonCloseRefusal(r);
  const wrongPersonClose = isBoardMember && r.kind === "PERSON_BG" && (
    <>
      <Button size="xs" fz={15} variant="default" color="red" disabled={busy || ownHousehold || !!wrongPersonBar} onClick={() => confirmCloseWrongPerson(r, (reason) => actions.closeWrongPerson(r.id, reason))}>
        Close: opened for the wrong person
      </Button>
      {wrongPersonBar && <Text size="xs" c="dimmed">{wrongPersonBar}</Text>}
    </>
  );
  const cancelBar = cancelRefusal(r);
  const cancelSignature = isBoardMember && signatureCancellable(r) && (
    <>
      <Button size="xs" fz={15} variant="default" color="red" disabled={busy || ownHousehold || !!cancelBar} onClick={() => confirmCancelSignature(r, (reason) => actions.cancelSignature(r.id, reason))}>
        Cancel recorded signature
      </Button>
      {cancelBar && <Text size="xs" c="dimmed">{cancelBar}</Text>}
    </>
  );
  const resetBar = resetRefusal(r);
  const releaseBar = releaseRefusal(r);
  const closeBar = heldRejectionRefusal(r);
  const resetReview = () => confirmResetReview(r, (reason, wrongPerson) => actions.resetReview(r.id, reason, wrongPerson));
  const isReview = r.kind === "PERSON_BG";

  return (
    <Card
      id={applicationAnchor(r.id)}
      tabIndex={-1}
      withBorder
      radius="md"
      padding="lg"
      data-highlighted={highlighted || undefined}
      style={highlighted ? { borderColor: "var(--mantine-color-yellow-6)", boxShadow: "0 0 0 2px var(--mantine-color-yellow-4)" } : undefined}
    >
      <Group justify="space-between" align="center" wrap="wrap">
        <div>
          <Text fw={700} fz="lg">{processLabel(r)}</Text>
          <Text size="xs" c="dimmed">
            {kindLabel(r.kind)} · {isReview ? "review" : "application"} #{r.id}
            {r.orgMembership?.isVolunteerFamily && <Text component="span" c="green"> · volunteer</Text>}
          </Text>
          {r.kind === "PERSON_BG" && <CountsToward r={r} rows={rows} onJump={onJump} />}
        </div>
        <Group gap="xs">
          {r.notRenewing && (
            <StatusFilterBadge value={NOT_RENEWING} active={active} onToggle={toggle} color="gray">
              Not renewing
            </StatusFilterBadge>
          )}
          <StatusFilterBadge value={r.status} active={active} onToggle={toggle} color={statusColor(r.status)}>
            {statusLabel(r.status)}
          </StatusFilterBadge>
        </Group>
      </Group>

      {r.status === "PENDING_EXTERNAL_ACTION" && (
        <Group gap="xl" wrap="wrap" mt="md">
          <div>
            <Text size="xs" c="dimmed" mb={4}>Contract</Text>
            {r.contractSignedAt ? (
              <Group gap="sm">
                <Text c="green" fw={600}>✓ Signed</Text>
                {cancelSignature}
              </Group>
            ) : (
              <Button size="xs" fz={15} disabled={busy || ownHousehold} onClick={() => actions.act(r.id, "mark-contract")}>
                Confirm contract signed
              </Button>
            )}
          </div>
          <div>
            <Text size="xs" c="dimmed" mb={4}>Background check started</Text>
            {householdCheckStarted(r, rows) ? (
              <Text c="green" fw={600}>✓ Started</Text>
            ) : (
              <Button size="xs" fz={15} variant="default" disabled={busy || leadsOf(r).length === 0} onClick={() => confirmMarkLead(r, (personId) => actions.markLeadCheckStarted(r.id, personId))}>
                Mark a lead&apos;s check started
              </Button>
            )}
          </div>
          {ownHousehold && !r.contractSignedAt && (
            <Text size="xs" c="dimmed">You can&apos;t confirm your own household&apos;s contract — someone outside your household must.</Text>
          )}
        </Group>
      )}

      {awaitingBg(r) && (
        <Group mt="md" gap="md" wrap="wrap" align="center">
          <Text size="sm" c="dimmed">
            Background check — <Text component="span" fw={600}>{approvals(r)}/2</Text> approvals toward clearance
            {r.subjectPerson ? "." : "; the first reviewer names the person."}
          </Text>
          {/* The board's way back from a reviewer's misclick: the review is still
              open, so discarding the attestations undoes it with nothing to unwind. */}
          {isBoardMember && approvals(r) > 0 && (
            <>
              <Button size="xs" fz={15} variant="default" disabled={busy || ownHousehold || !!resetBar} onClick={resetReview}>
                Discard approvals — start the review over
              </Button>
              {resetBar && <Text size="xs" c="dimmed">{resetBar}</Text>}
            </>
          )}
          {isBoardMember && dismissable(r) && (
            <Button size="xs" fz={15} variant="default" disabled={busy || ownHousehold} onClick={() => confirmDismiss(r, (reason) => actions.dismissReview(r.id, reason))}>
              Dismiss: opened by mistake
            </Button>
          )}
          {wrongPersonClose}
        </Group>
      )}

      {waitingOnCheckReview(r, rows) && <CheckReviewWait r={r} rows={rows} onJump={onJump} />}

      {r.status === "PENDING_PAYMENT" && (
        <Group mt="md" gap="md" wrap="wrap" align="center">
          <Text size="sm" c="dimmed">Awaiting payment.</Text>
          {isBoardMember && (
            <Button size="xs" fz={15} disabled={busy || ownHousehold} onClick={() => actions.handleCertify(r.id)}>
              Activate without payment{r.bgClearedAt ? "" : " (holds for background check)"}
            </Button>
          )}
          {cancelSignature}
          {isBoardMember && ownHousehold && (
            <Text size="xs" c="dimmed">You can&apos;t certify your own household&apos;s application — someone outside your household must.</Text>
          )}
        </Group>
      )}

      {r.status === "PENDING_BG_CLEARANCE" && (
        <Text size="sm" c="dimmed" mt="md">
          Paid — membership activates automatically once the background check clears.
        </Text>
      )}

      {r.status === "BLOCKED" && (
        <Alert color="red" variant="light" mt="md" title={REJECTION_TITLES[reviewRejection(r) ?? "none"]}>
          {r.paidAt && (
            <Text size="sm" c="red" fw={700} mb="sm">
              💸 This household already paid — a refund is likely needed (membership was not activated).
            </Text>
          )}
          {isBoardMember ? (
            <>
              <Text size="sm" mb="sm">
                A reset sends the review back for two reviewers to decide again, and gives back a check
                date two rejections ended. Until two reviewers have rejected it, the one who did may also
                change their answer to approve, which starts it over and counts as the first approval.
                An application blocked by a person&apos;s check review moves on when that review is reset.
              </Text>
              <Group gap="xs">
                <Button size="xs" fz={15} variant="default" disabled={busy || ownHousehold || !!resetBar} onClick={resetReview}>
                  Reset for re-review
                </Button>
                {resetBar && <Text size="xs" c="dimmed">{resetBar}</Text>}
                {wrongPersonClose}
                {cancelSignature}
                {releasable(r, rows) && (
                  <>
                    <Button size="xs" fz={15} variant="default" disabled={busy || ownHousehold || !!releaseBar} onClick={() => confirmRelease(r, (reason) => actions.releaseApplication(r.id, reason))}>
                      Release
                    </Button>
                    {releaseBar && <Text size="xs" c="dimmed">{releaseBar}</Text>}
                  </>
                )}
              </Group>
              {releasable(r, rows) && !releaseBar && (
                <Text size="xs" c="dimmed" mt="sm">Nobody in this household is under a rejected check review now, so the Board can release it.</Text>
              )}
              {ownHousehold && (
                <Text size="xs" c="dimmed" mt="sm">
                  {isReview
                    ? "You can't reset the check review of someone in your own household — someone outside your household must."
                    : "You can't reset or release your own household's application — someone outside your household must."}
                </Text>
              )}
            </>
          ) : (
            <Text size="sm" c="dimmed">A board member can reset this review.</Text>
          )}
        </Alert>
      )}

      {!showArchived && refundable(r) && (
        <Group mt="md" gap="md" wrap="wrap" align="center">
          <Button size="xs" fz={15} variant="default" disabled={busy || ownHousehold} onClick={() => actions.handleRefund(r.id)}>
            Record refund
          </Button>
          <Text size="xs" c="dimmed">
            {ownHousehold
              ? "You can't record a refund on your own household's application — someone outside your household must."
              : r.status === "BLOCKED"
                ? "After refunding in Shopify. The application stays blocked, or closes if the household is denied."
                : "After refunding in Shopify. The application goes back to awaiting payment, or closes if the household is denied; the background check is unchanged."}
          </Text>
        </Group>
      )}

      <Group justify="flex-end" mt="md">
        {showArchived ? (
          <Group gap="md" wrap="wrap" align="center">
            {reopenRefusal && <Text size="xs" c="dimmed">{reopenRefusal}</Text>}
            {r.closedAsWrongPerson ? isBoardMember && (
              <Button size="xs" fz={15} variant="default" disabled={busy || ownHousehold || !!reopenRefusal} onClick={() => confirmReopenWrongPerson(r, (reason) => actions.reopenWrongPerson(r.id, reason))}>
                Reopen: closed as wrong person
              </Button>
            ) : (
              <Button size="xs" fz={15} disabled={busy || ownHousehold || !!reopenRefusal} onClick={() => actions.unarchive(r.id)}>
                Reopen
              </Button>
            )}
          </Group>
        ) : closable(r) && (
          <Group gap="md" wrap="wrap" align="center">
            {/* The server tells someone in the household only that they may not act, not about the rejection. */}
            {closeBar && !ownHousehold && <Text size="xs" c="dimmed">{closeBar}</Text>}
            <Button size="xs" fz={15} variant="subtle" color="red" disabled={busy || ownHousehold || !!closeBar} onClick={() => confirmArchive(r, () => actions.archive(r.id))}>
              {isReview ? "Close check review" : "Close application"}
            </Button>
          </Group>
        )}
      </Group>
    </Card>
  );
}
