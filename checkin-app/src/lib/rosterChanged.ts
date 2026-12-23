// On globalThis: each route chunk can load its own copy of this module and of the caches that listen to it.
const STORE = Symbol.for("@checkin/rosterChanged/listeners");
const shared = globalThis as typeof globalThis & { [STORE]?: Set<() => void> };
const listeners = (shared[STORE] ??= new Set<() => void>());

/** Registers a cache's clear. Call it from the module that holds the cache, as that module loads. */
export function onRosterChanged(clear: () => void): void {
    listeners.add(clear);
}

/** Clears every cached roster, before it returns. Call after a write to what a roster shows commits. */
export function rosterChanged(): void {
    for (const clear of listeners) clear();
}
