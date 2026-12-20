import type { DbClient } from "@/lib/db-client";
import { apiError } from "@/lib/api-response";
import { isPrismaError, uniqueViolationFields } from "@/lib/prismaUniqueViolation";

/** The key two tool names collide on: trimmed and lower-cased, inner spaces kept. */
export const toolNameKey = (name: string): string => name.trim().toLowerCase();

/** The columns a tool write sets for a name. Every writer of `Tool.name` spreads this. */
export const toolNameFields = (name: string) => ({ name: name.trim(), nameKey: toolNameKey(name) });

/** The tool columns the shop routes return. */
export const TOOL_SELECT = { id: true, name: true, safetyGuide: true } as const;

export const TOOL_NAME_REQUIRED = "Tool name is required";

export const TOOL_UNNAMED = "This tool has no name; rename it first";

/** True for a name a tool may carry: a string with something besides spaces. */
export const isToolName = (name: unknown): name is string => typeof name === "string" && name.trim() !== "";

/** A collision on the nameKey unique index. */
export function isToolNameTaken(error: unknown): boolean {
    return isPrismaError(error, "P2002") && Boolean(uniqueViolationFields(error)?.includes("nameKey"));
}

/** The 409 for a name another tool holds, naming that tool as it is stored. */
export async function toolNameTakenResponse(db: DbClient, name: string) {
    const existing = await db.tool.findUnique({ where: { nameKey: toolNameKey(name) }, select: { name: true } });
    return apiError(`A tool named "${existing?.name ?? name.trim()}" already exists.`, 409);
}
