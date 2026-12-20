import { randomUUID } from "crypto";
import { programNameFields } from "@/lib/programs/nameKey";

/** Program-create name fields with a key no other row holds, so fixtures may reuse a name within a membership year. */
export const fixtureProgramName = (name: string) => {
    const fields = programNameFields(name);
    return { ...fields, nameKey: `${fields.nameKey}\t${randomUUID()}` };
};
