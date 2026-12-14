import { parseId } from "@checkin/component-kit";
import { toApiResponseError } from "@/lib/components/route";
import { badRequest } from "@/security/handler";

/** The program id in a reservation route's path, or a 400. */
export function programIdParam(id: string): number {
    try {
        return parseId(id, "program ID");
    } catch (error) {
        throw toApiResponseError(error);
    }
}

/** The person id in a reservation route's path, or a 400. */
export function personIdParam(personId: string): number {
    const id = Number(personId);
    if (!Number.isSafeInteger(id) || id <= 0) throw badRequest("Invalid person ID");
    return id;
}

/** Runs a reservation service call, turning its refusals into API errors. */
export async function asApi<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw toApiResponseError(error);
    }
}
