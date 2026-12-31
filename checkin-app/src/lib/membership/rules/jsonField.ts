import type { Prisma } from "@/generated/prisma/client";

export function jsonField(json: Prisma.JsonValue | null, key: string): Prisma.JsonValue | undefined {
    return json !== null && typeof json === "object" && !Array.isArray(json) ? json[key] : undefined;
}
