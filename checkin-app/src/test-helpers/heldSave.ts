import { act, fireEvent, screen } from "@testing-library/react";

const answered = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/**
 * Stubs `global.fetch` for a dialog's save. A read answers from `reads`, by the end of its URL, and an
 * unmatched one 404s; one whose function throws never reached the server. A write waits until `answer`
 * settles it; `answer("offline")` fails it on the network.
 */
export function mockHeldSave(reads: Record<string, () => unknown>) {
    const writes: string[] = [];
    const waiting: { resolve: (res: Response) => void; reject: (e: Error) => void }[] = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if ((init?.method ?? "GET") === "GET") {
            const key = Object.keys(reads).find((k) => url.endsWith(k));
            return key === undefined ? answered(404, {}) : answered(200, reads[key]());
        }
        writes.push(String(init?.body));
        return new Promise<Response>((resolve, reject) => { waiting.push({ resolve, reject }); });
    }) as unknown as typeof fetch;
    const answer = async (status: number | "offline", body: unknown = {}) => {
        const save = waiting.shift();
        if (!save) throw new Error("No save is waiting for an answer");
        await act(async () => {
            if (status === "offline") save.reject(new TypeError("fetch failed"));
            else save.resolve(answered(status, body));
        });
    };
    return { writes, answer };
}

/** Longer than a Mantine modal takes to fade out, so a dialog that is closing has gone. */
export const pastFadeOut = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 400); }));

/** Tries Escape, a click outside and the header's close button on the open dialog, then waits out a fade. */
export async function tryToDismiss() {
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    const overlay = document.querySelector(".mantine-Modal-overlay");
    if (!overlay) throw new Error("No modal overlay");
    fireEvent.click(overlay);
    const close = dialog.querySelector(".mantine-Modal-close");
    if (!close) throw new Error("No close button");
    fireEvent.click(close);
    await pastFadeOut();
}
