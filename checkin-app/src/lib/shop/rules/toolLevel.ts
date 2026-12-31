import type { ToolLevel } from "@/generated/prisma/client";

export const CERTIFIER_LEVEL = "MAY_CERTIFY_OTHERS" satisfies ToolLevel;

export const NOT_A_CERTIFIER_MESSAGE = "Forbidden: You are not authorized to certify users on this tool";
export const CERTIFIER_GRANT_REFUSAL = "Forbidden: Only admins and board members can grant the Certifier level";

// Rank, lowest first; it differs from the enum's declaration order (DOF ranks above CERTIFIED).
const LEVEL_RANK: readonly ToolLevel[] = [
    "BASIC",
    "CERTIFIED",
    "DOF",
    "INSTRUCTOR",
    CERTIFIER_LEVEL,
];

function isLowering(from: ToolLevel | undefined, to: ToolLevel): boolean {
    return from !== undefined && LEVEL_RANK.indexOf(to) < LEVEL_RANK.indexOf(from);
}

/**
 * Why the caller can't ask for this level on the tool, whoever it is for, or null when they can.
 * A certifier on the tool sets the levels below certifier and can't name new certifiers.
 */
export function judgeCertificationRequest({ callerIsCertifier, isSysadminOrBoard, level }: {
    callerIsCertifier: boolean;
    isSysadminOrBoard: boolean;
    level: ToolLevel;
}): string | null {
    if (!callerIsCertifier && !isSysadminOrBoard) return NOT_A_CERTIFIER_MESSAGE;
    if (level === CERTIFIER_LEVEL && !isSysadminOrBoard) return CERTIFIER_GRANT_REFUSAL;
    return null;
}

/** "needsToolCertifier": the write goes ahead only if the caller is a certifier on this tool. */
export type LevelChange = "targetNotMember" | "targetIsCertifier" | "needsToolCertifier" | "write";

/** What a change from the target's `current` level, undefined when they hold none, to `level` comes to. */
export function judgeLevelChange({ current, level, targetIsActiveMember, isBoardMember }: {
    current: ToolLevel | undefined;
    level: ToolLevel;
    targetIsActiveMember: boolean;
    isBoardMember: boolean;
}): LevelChange {
    // Lowering a level is allowed whatever the target's household standing; raising or a first level is not.
    if (!targetIsActiveMember && !isLowering(current, level)) return "targetNotMember";
    // A certifier's level is the Board's alone to change; a sysadmin is refused too.
    if (current === CERTIFIER_LEVEL) return isBoardMember ? "write" : "targetIsCertifier";
    return level === CERTIFIER_LEVEL ? "write" : "needsToolCertifier";
}

/** The caller, on one tool. */
export type ToolLevelActor = { callerIsCertifier: boolean; isSysadminOrBoard: boolean; isBoardMember: boolean };

/** The person whose level on that tool is set; `current` is undefined when they hold none. */
export type ToolLevelTarget = { current: ToolLevel | undefined; targetIsActiveMember: boolean };

/** The levels the actor may set on the tool for the target, lowest first. */
export function grantableToolLevels(actor: ToolLevelActor, target: ToolLevelTarget): ToolLevel[] {
    return LEVEL_RANK.filter((level) => {
        if (judgeCertificationRequest({ ...actor, level }) !== null) return false;
        const change = judgeLevelChange({ ...target, level, isBoardMember: actor.isBoardMember });
        return change === "write" || (change === "needsToolCertifier" && actor.callerIsCertifier);
    });
}
