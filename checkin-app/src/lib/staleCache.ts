/**
 * In-process cache for read routes whose payload changes slowly (today: the
 * public programs directory). It keeps a route answering while Aurora resumes
 * from auto-pause (~30s).
 *
 * Fresh copy → served as is. Expired copy → wait up to REFRESH_WAIT_MS for a
 * fresh read, then serve the copy, at any age, if the read is slow or fails; a
 * slow read keeps running and updates the copy. No copy → wait for the read.
 * Each key has at most one read in flight, which concurrent requests share.
 *
 * Per-task memory only: nothing is shared or persisted across tasks.
 */
type Entry = { value: unknown; at: number };
const store = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

const REFRESH_WAIT_MS = 2_500;

function refresh<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const read = fn()
        .then((value) => {
            store.set(key, { value, at: Date.now() });
            return value;
        })
        .finally(() => { inflight.delete(key); });
    inflight.set(key, read);
    return read;
}

export async function staleWhileRevalidate<T>(
    key: string,
    freshMs: number,
    fn: () => Promise<T>,
): Promise<{ value: T; stale: boolean }> {
    const hit = store.get(key);
    if (hit && Date.now() - hit.at < freshMs) return { value: hit.value as T, stale: false };

    const fresh = refresh(key, fn).then((value) => ({ value, stale: false }));
    if (!hit) return fresh;

    const copy = { value: hit.value as T, stale: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof copy>((resolve) => {
        timer = setTimeout(() => resolve(copy), REFRESH_WAIT_MS);
    });
    return Promise.race([fresh.catch(() => copy), deadline]).finally(() => clearTimeout(timer));
}

/** Test hook. */
export function clearStaleCache() {
    store.clear();
    inflight.clear();
}
