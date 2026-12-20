import { FLAG_TO_KIND, ROLE_FLAGS, type RoleFlag } from "@/lib/roles";

/** Role flags a fixture person is given. */
export type FixtureRoles = Partial<Record<RoleFlag, boolean>>;

/** A nested `roles` write for a person create or update: the PersonRole rows its true flags name, which every role reader goes by. */
export function roleRows(flags: FixtureRoles) {
    const data = ROLE_FLAGS.filter((flag) => flags[flag]).map((flag) => ({ role: FLAG_TO_KIND[flag] }));
    return { createMany: { data, skipDuplicates: true } };
}
