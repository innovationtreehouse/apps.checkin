"use client";

import { useState } from "react";
import { Box, Button, Group, Modal, Stack, Switch, Text, Tooltip } from "@mantine/core";
import { errorMessage, HttpError, showError, showSuccess } from "@checkin/component-ui";
import { api } from "@/lib/api";
import { modals } from "@mantine/modals";
import { roleLabel } from "@/components/ui/RoleBadge";
import { orderRoleChanges, ROLE_FLAGS, type RoleFlag } from "@/lib/roles";
import { managesKeyVolunteers, roleChangeRefusal, type RoleChangeRefusal } from "@/lib/person/rules/roles";
import { useOrgTime } from "@/components/TimezoneProvider";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "@/lib/membership/positionCheckCode";

export type RolesEditTarget = {
  id: number;
  name: string | null;
  email: string | null;
  isSysadmin?: boolean;
  isBoardMember?: boolean;
  isKeyholder?: boolean;
  isBackgroundCheckReviewer?: boolean;
  isOperations?: boolean;
  isInventoryManager?: boolean;
  isFinance?: boolean;
  isKeyVolunteer?: boolean;
  // Key Volunteer Agreement standing, from GET /api/roles.
  kvaSignedCurrent?: boolean;
  kvaSignedAt?: string | null;
  kvaOpenProcessId?: number | null;
  // ops-stg access gate escape hatch. NOT one of the ROLE_FLAGS above —
  // sysadmin-settable only (see PATCH /api/roles), so it is edited separately
  // below rather than folded into the ROLE_FLAGS loop's board-symmetric switches.
  canAccessStaging?: boolean;
};

/** The subset of the session actor this modal needs to decide which role changes to offer. */
export type RolesEditActor = {
  isSysadmin?: boolean;
  isBoardMember?: boolean;
};

export interface RolesEditModalProps {
  /** Person being edited; the modal is open iff this is non-null. */
  target: RolesEditTarget | null;
  /** The acting session user (decides which switches are offered; the endpoint enforces the rule). */
  me: RolesEditActor | undefined;
  /** How many people hold the board role, the target included. */
  boardCount: number;
  /** The target is the viewer or in their household, so the server refuses every change this window makes. */
  ownHousehold?: boolean;
  onClose: () => void;
  /** Called with the server's post-write user (five booleans + id/email/name) after a successful save. */
  onSaved: (updatedUser: RolesEditTarget) => void;
}

/** Read the role-flags subset off a target, defaulting every ROLE_FLAGS key to false — the
 * one place the flag list is enumerated, so adding a flag to ROLE_FLAGS is enough. */
function flagsFromTarget(t: RolesEditTarget | null): Record<RoleFlag, boolean> {
  return Object.fromEntries(ROLE_FLAGS.map((f) => [f, !!t?.[f]])) as Record<RoleFlag, boolean>;
}

/** The role changes between the saved roles and the form. */
function changedRoles(saved: Record<RoleFlag, boolean>, form: Record<RoleFlag, boolean>): Partial<Record<RoleFlag, boolean>> {
  const changed: Partial<Record<RoleFlag, boolean>> = {};
  for (const field of ROLE_FLAGS) {
    if (form[field] !== saved[field]) changed[field] = form[field];
  }
  return changed;
}

const REFUSAL_WORDING: Record<Exclude<RoleChangeRefusal["reason"], "matrix">, string> = {
  "last-board-member": "Cannot remove the last board member",
  "denied-household": "This person's household has been denied membership",
  "agreement-required": "Granted only to a Key Volunteer who has signed the current Key Volunteer Agreement",
  "removal-order": "Remove Board, BG reviewer and Finance first",
};

const OWN_HOUSEHOLD_WORDING =
  "You cannot change roles for yourself or anyone in your own household — someone outside your household must.";

const refusalWording = (refusal: RoleChangeRefusal) =>
  refusal.reason === "matrix" ? refusal.message : REFUSAL_WORDING[refusal.reason];

/** Each change the server would refuse if `form` were saved, judged in the order the server writes them. */
function refusedChanges(
  target: RolesEditTarget,
  form: Record<RoleFlag, boolean>,
  me: RolesEditActor | undefined,
  boardCount: number,
): Map<RoleFlag, RoleChangeRefusal> {
  const held = flagsFromTarget(target);
  const refused = new Map<RoleFlag, RoleChangeRefusal>();
  for (const [flag, on] of orderRoleChanges(changedRoles(held, form))) {
    const refusal = roleChangeRefusal({
      flag,
      on,
      move: false,
      actor: { isBoardMember: !!me?.isBoardMember, isSysadmin: !!me?.isSysadmin },
      held,
      boardExists: boardCount > 0,
      boardCount,
      // The window isn't told the household's standing, so it offers the grant; the server refuses a denied or archived household.
      target: { household: { orgMembership: null } },
      signedAgreement: !!target.kvaSignedCurrent,
    });
    if (refusal) refused.set(flag, refusal);
    held[flag] = on;
  }
  return refused;
}

/**
 * The role editor: one switch per ROLE_FLAGS entry, its confirm-delta modal and the
 * PATCH /api/roles call. Opened only from the holders-first `/membership-ops/roles` page.
 */
export function RolesEditModal({ target, me, boardCount, ownHousehold = false, onClose, onSaved }: RolesEditModalProps) {
  const [rolesForm, setRolesForm] = useState<Record<RoleFlag, boolean>>(() => flagsFromTarget(null));
  // Tracked separately from rolesForm: canAccessStaging is not a ROLE_FLAGS entry
  // (see RolesEditTarget) — it has its own sysadmin-only rule, not the board-symmetric matrix.
  const [stagingForm, setStagingForm] = useState(false);
  const [savingRoles, setSavingRoles] = useState(false);
  const { formatDate } = useOrgTime();

  // Another person seeds the form afresh; a reread of the same person keeps the switches flipped and not yet saved.
  const [seededFor, setSeededFor] = useState<RolesEditTarget | null>(null);
  if (seededFor !== target) {
    setSeededFor(target);
    if (target) {
      const before = seededFor?.id === target.id ? seededFor : null;
      const flips = before ? changedRoles(flagsFromTarget(before), rolesForm) : {};
      setRolesForm({ ...flagsFromTarget(target), ...flips });
      if (!before || stagingForm === !!before.canAccessStaging) setStagingForm(!!target.canAccessStaging);
    }
  }

  const mayManageKeyVolunteers = managesKeyVolunteers(me ?? {}, boardCount > 0);
  const refusedNow = target ? refusedChanges(target, rolesForm, me, boardCount) : new Map<RoleFlag, RoleChangeRefusal>();

  /** Why flipping this switch would make a save the server refuses, or null. A flipped switch can always flip back. */
  const flipRefusal = (field: RoleFlag): string | null => {
    if (!target || rolesForm[field] !== !!target[field]) return null;
    const refusedAfter = refusedChanges(target, { ...rolesForm, [field]: !rolesForm[field] }, me, boardCount);
    const own = refusedAfter.get(field);
    if (own) return refusalWording(own);
    // Only removing Key Volunteer can refuse another change: a gated role granted in the same save.
    return [...refusedAfter.keys()].some((f) => !refusedNow.has(f)) ? REFUSAL_WORDING["removal-order"] : null;
  };

  const [recording, setRecording] = useState(false);
  // Records a paper signature on the open agreement (the Board's record-by-hand action).
  const recordSignedByHand = async (t: RolesEditTarget, processId: number) => {
    setRecording(true);
    try {
      await api('/api/membership-ops/applications/external', {
        method: 'POST',
        body: JSON.stringify({ processId, action: 'mark-contract' }),
      });
      showSuccess("Key Volunteer Agreement recorded as signed.");
      onSaved({ ...t, kvaSignedCurrent: true, kvaSignedAt: new Date().toISOString(), kvaOpenProcessId: null });
    } catch (err) {
      showError(errorMessage(err));
    } finally {
      setRecording(false);
    }
  };

  type Delta = Partial<Record<RoleFlag, boolean>> & { canAccessStaging?: boolean; acknowledgeCheck?: boolean };

  const saveRoles = async (t: RolesEditTarget, delta: Delta) => {
    setSavingRoles(true);
    try {
      const data = await api<{ user: RolesEditTarget }>('/api/roles', {
        method: 'PATCH',
        body: JSON.stringify({ targetUserId: t.id, ...delta }),
      });
      showSuccess("Roles updated.");
      onSaved(data.user);
      onClose();
    } catch (err) {
      // Revert the form to the target's last-known-good state.
      const revert = () => {
        setRolesForm(flagsFromTarget(t));
        setStagingForm(!!t.canAccessStaging);
      };
      // Nothing is refused for a check that isn't current: the assigner acknowledges it and the save goes through.
      if (err instanceof HttpError && err.code === CHECK_ACKNOWLEDGEMENT_CODE && !delta.acknowledgeCheck) {
        modals.openConfirmModal({
          title: `${t.name || t.email} isn't current on their background check`,
          children: <Text size="sm">{err.message}</Text>,
          labels: { confirm: 'Got it', cancel: 'Cancel' },
          onConfirm: () => saveRoles(t, { ...delta, acknowledgeCheck: true }),
          onCancel: revert,
        });
        return;
      }
      revert();
      showError(errorMessage(err));
    } finally {
      setSavingRoles(false);
    }
  };

  const handleSaveRoles = () => {
    if (!target) return;
    const delta: Delta = changedRoles(flagsFromTarget(target), rolesForm);
    // Sysadmin-only, and only rendered for a sysadmin actor (see the switch below) —
    // but re-derive from target rather than trust the rendered-or-not state, so a
    // stale `me` prop can never smuggle a delta the server would reject anyway.
    if (me?.isSysadmin && stagingForm !== !!target.canAccessStaging) {
      delta.canAccessStaging = stagingForm;
    }
    if (Object.keys(delta).length === 0) {
      onClose();
      return;
    }
    const deltaText = [
      ...(Object.keys(delta) as (RoleFlag | 'canAccessStaging')[])
        .filter((f): f is RoleFlag => f !== 'canAccessStaging')
        .map((f) => `${delta[f] ? 'Grant' : 'Revoke'} ${roleLabel(f)}`),
      ...(delta.canAccessStaging !== undefined ? [`${delta.canAccessStaging ? 'Grant' : 'Revoke'} staging access`] : []),
    ].join('; ');
    modals.openConfirmModal({
      title: "Update roles?",
      children: (
        <Text size="sm">
          {deltaText} — for <strong>{target.name || target.email}</strong>
        </Text>
      ),
      labels: { confirm: 'Save', cancel: 'Cancel' },
      onConfirm: () => saveRoles(target, delta),
    });
  };

  return (
    <Modal opened={target !== null} onClose={onClose} title={<Text span fw={700} fz="lg">Edit Roles — {target?.name || target?.email}</Text>}>
      <Stack>
        {ownHousehold && <Text size="sm" c="dimmed">{OWN_HOUSEHOLD_WORDING}</Text>}
        {ROLE_FLAGS.map((field) => {
          const reason = ownHousehold ? null : flipRefusal(field);
          const processId = target?.kvaOpenProcessId ?? null;
          const switchEl = (
            <Switch
              label={roleLabel(field)}
              checked={rolesForm[field]}
              disabled={ownHousehold || reason !== null}
              onChange={(e) => {
                const checked = e.currentTarget.checked;
                setRolesForm((f) => ({ ...f, [field]: checked }));
              }}
            />
          );
          return (
            <div key={field}>
              {reason ? (
                <Tooltip label={reason}>
                  <Box>{switchEl}</Box>
                </Tooltip>
              ) : switchEl}
              {field === 'isKeyVolunteer' && target?.isKeyVolunteer && (
                <Group gap="xs" mt={4} ml={52}>
                  <Text size="xs" c={target.kvaSignedCurrent ? 'dimmed' : 'orange'}>
                    {target.kvaSignedCurrent
                      ? `Signed the current agreement${target.kvaSignedAt ? ` on ${formatDate(target.kvaSignedAt)}` : ''}`
                      : 'Has not signed the current agreement'}
                  </Text>
                  {processId !== null && mayManageKeyVolunteers && (
                    <Button
                      size="compact-xs"
                      variant="light"
                      loading={recording}
                      disabled={ownHousehold}
                      onClick={() => modals.openConfirmModal({
                        title: "Record a paper signature?",
                        children: <Text size="sm">Record that {target.name || target.email} signed the Key Volunteer Agreement on paper.</Text>,
                        labels: { confirm: 'Record', cancel: 'Cancel' },
                        onConfirm: () => recordSignedByHand(target, processId),
                      })}
                    >
                      Record signed by hand
                    </Button>
                  )}
                </Group>
              )}
            </div>
          );
        })}
        {/* canAccessStaging: sysadmin-only, not one of ROLE_FLAGS above — hidden
            entirely for a board-only actor rather than shown disabled, since they
            have no path to grant it regardless (mirrors the PATCH route's guard). */}
        {me?.isSysadmin && (
          <Switch
            label="Staging access (ops-stg)"
            description="Admits this person to ops-stg even though they are not a verified org member."
            checked={stagingForm}
            disabled={ownHousehold}
            onChange={(e) => setStagingForm(e.currentTarget.checked)}
          />
        )}
        {[...refusedNow].map(([field, refusal]) => (
          <Text key={field} size="sm" c="red">{roleLabel(field)}: {refusalWording(refusal)}</Text>
        ))}
      </Stack>
      <Group justify="flex-end" mt="lg">
        <Button variant="default" onClick={onClose} disabled={savingRoles}>Cancel</Button>
        <Button onClick={handleSaveRoles} disabled={savingRoles || ownHousehold || refusedNow.size > 0} loading={savingRoles}>Save</Button>
      </Group>
    </Modal>
  );
}
