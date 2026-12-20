import { config } from "@/lib/config";
import type { DbClient } from "@/lib/db-client";
import { enqueueToPerson } from "@/lib/emailOutbox";
import { ROLE_LABEL } from "@/lib/membership/positionHolders";
import { FLAG_TO_KIND, type RoleFlag } from "@/lib/roles";

/**
 * The emails telling a person of a change to what they hold: a role, a program's lead, a core
 * volunteer place. Each is written in the change's transaction under a key naming the change; the
 * caller sends the rows with `deliverOutbox` after commit.
 */

type ProgramRef = { id: number; name: string };

const programLink = (programId: number): string => `${config.baseUrl()}/program-ops/programs/${programId}`;

/**
 * Writes, through `db`, the emails telling a program's new leader they lead it and its previous
 * leader that they no longer do. `changeId` is the audit row of the change; send the rows after commit.
 */
export async function enqueueLeaderChange(db: DbClient, program: ProgramRef, previousLeaderId: number | null, newLeaderId: number | null, changeId: number): Promise<number[]> {
    if (previousLeaderId === newLeaderId) return [];
    const ids: number[] = [];
    if (newLeaderId !== null) {
        ids.push(await enqueueToPerson(db, {
            personId: newLeaderId,
            key: "program.leaderAssigned",
            ctx: (name) => ({ name, programName: program.name, actionLink: programLink(program.id) }),
            change: `made leader of ${program.name}`,
            idempotencyKey: `program-leader-assigned:${program.id}:${newLeaderId}:${changeId}`,
        }));
    }
    if (previousLeaderId !== null) {
        ids.push(await enqueueToPerson(db, {
            personId: previousLeaderId,
            key: "program.leaderRemoved",
            ctx: (name) => ({ name, programName: program.name }),
            change: `no longer leader of ${program.name}`,
            idempotencyKey: `program-leader-removed:${program.id}:${previousLeaderId}:${changeId}`,
        }));
    }
    return ids;
}

/** Writes, through `db`, the email telling a new program's leader it was created, with its link. */
export async function enqueueNewProgramLeader(db: DbClient, program: ProgramRef & { leadMentorId: number | null }): Promise<number[]> {
    if (program.leadMentorId === null) return [];
    return [await enqueueToPerson(db, {
        personId: program.leadMentorId,
        key: "program.assignment",
        ctx: () => ({ programName: program.name, actionLink: programLink(program.id) }),
        change: `leader of new program ${program.name}`,
        idempotencyKey: `program-created:${program.id}`,
    })];
}

/** A committed role change; `changeId` is its audit row. */
export type RoleChange = { personId: number; flag: RoleFlag; on: boolean; changeId: number };

/** Writes, through `db`, the email telling each person a role change reached that they now hold, or no longer hold, the role. */
export async function enqueueRoleChanges(db: DbClient, changes: readonly RoleChange[]): Promise<number[]> {
    const ids: number[] = [];
    for (const { personId, flag, on, changeId } of changes) {
        const role = ROLE_LABEL[FLAG_TO_KIND[flag]];
        ids.push(await enqueueToPerson(db, {
            personId,
            key: on ? "role.granted" : "role.revoked",
            ctx: (name) => ({ name, role }),
            change: `${role} ${on ? "granted" : "removed"}`,
            idempotencyKey: `role-change:${changeId}`,
        }));
    }
    return ids;
}

/**
 * Writes, through `db`, the email telling a program volunteer they were made one of its core
 * volunteers, or are no longer one. `changeId` names the change: its audit row, or a fixed tag.
 */
export async function enqueueCoreVolunteerChange(db: DbClient, program: ProgramRef, personId: number, isCore: boolean, changeId: number | string): Promise<number> {
    return isCore
        ? enqueueToPerson(db, {
            personId,
            key: "program.coreVolunteerAdded",
            ctx: (name) => ({ name, programName: program.name, actionLink: programLink(program.id) }),
            change: `made core volunteer of ${program.name}`,
            idempotencyKey: `core-volunteer-added:${program.id}:${personId}:${changeId}`,
        })
        : enqueueToPerson(db, {
            personId,
            key: "program.coreVolunteerRemoved",
            ctx: (name) => ({ name, programName: program.name }),
            change: `no longer core volunteer of ${program.name}`,
            idempotencyKey: `core-volunteer-removed:${program.id}:${personId}:${changeId}`,
        });
}
