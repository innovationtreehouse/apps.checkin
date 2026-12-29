/**
 * Guarded routing: a choice among a machine's events, made from facts. A router
 * is declared as data beside its machine: the states it leaves from, and routes
 * checked in order, each a guard and the event it picks, the last with no guard.
 * `route` is pure: it names an event, and `apply` then moves the row by it. No
 * route is a stored state; the artifacts draw each as a choice point.
 */
import type { EventSpec } from "./machine";
import type { RouterSpec } from "./artifacts";
import type { Transition } from "./transitions";

export type Route<G extends string, E extends string> = { readonly when?: G; readonly event: E };

export type Router<S extends string, E extends string, G extends string, Ctx> = {
    readonly name: string;
    readonly from: readonly S[];
    readonly routes: readonly Route<G, E>[];
    readonly guards: { readonly [Name in G]: (context: Ctx) => boolean };
    /** Each route's destination, from its event. */
    readonly to: { readonly [Name in E]?: S };
};

/**
 * Declares a router over `machine`'s events. Throws unless every route but the
 * last has a guard, the last has none, and every route's event leaves from every
 * state the router leaves from, so `route` is total over `from` and `apply`
 * accepts the event it picks.
 */
export function defineRouter<S extends string, E extends string, const G extends string, Ctx>(
    machine: { readonly events: { readonly [Name in E]: EventSpec<S> } },
    router: Omit<Router<S, E, G, Ctx>, "to">,
): Router<S, E, G, Ctx> {
    const { name, from, routes } = router;
    if (routes.length === 0) throw new Error(`Router ${name} has no routes.`);
    routes.forEach((r, i) => {
        const last = i === routes.length - 1;
        if (last && r.when !== undefined) throw new Error(`Router ${name}: the last route must have no guard, so every row finds an event.`);
        if (!last && r.when === undefined) throw new Error(`Router ${name}: only the last route may have no guard.`);
        const missing = from.filter((state) => !machine.events[r.event].from.includes(state));
        if (missing.length > 0) throw new Error(`Router ${name}: event ${r.event} does not leave from ${missing.join(", ")}.`);
    });
    const to: { [Name in E]?: S } = {};
    for (const r of routes) to[r.event] = machine.events[r.event].to;
    return { ...router, to };
}

/** The event `router` picks for a row in `state` with `context`: the first route whose guard holds. Throws unless `state` is one the router leaves from. */
export function route<S extends string, E extends string, G extends string, Ctx>(router: Router<S, E, G, Ctx>, state: S, context: Ctx): E {
    if (!router.from.includes(state)) throw new Error(`Router ${router.name} does not leave from ${state}.`);
    const picked = router.routes.find((r) => r.when === undefined || router.guards[r.when](context));
    if (!picked) throw new Error(`Router ${router.name} found no route.`);
    return picked.event;
}

/** The events a router picks among. */
export function routedEvents<E extends string>(router: { readonly routes: readonly Route<string, E>[] }): Set<E> {
    return new Set(router.routes.map((r) => r.event));
}

/**
 * A router as the artifacts draw it: one choice point per guarded route, in
 * order. Each source state enters the first; each choice goes to its route's
 * destination when its guard holds, and to the next choice otherwise; the last
 * choice's other branch is the unguarded route.
 */
export function routerSpec<S extends string, E extends string, G extends string, Ctx>(router: Router<S, E, G, Ctx>): RouterSpec {
    const guarded = router.routes.slice(0, -1);
    const fallback = router.routes[router.routes.length - 1];
    const choices = guarded.map((r) => `${router.name}_${r.when}`);
    const target = (event: E): string => router.to[event] ?? event;
    const edge = (from: string, to: string, label: string): Transition<string, string> => ({ from, to, event: label, actor: "system", guardSite: router.name });
    const first = choices.length > 0 ? edge("", choices[0], router.name) : edge("", target(fallback.event), `${router.name} ${fallback.event}`);
    const edges = [
        ...router.from.map((state) => ({ ...first, from: state })),
        ...guarded.flatMap((r, i) => [
            edge(choices[i], target(r.event), `[${r.when}] ${r.event}`),
            i + 1 < choices.length ? edge(choices[i], choices[i + 1], "[else]") : edge(choices[i], target(fallback.event), `[else] ${fallback.event}`),
        ]),
    ];
    return { name: router.name, from: router.from, destinations: router.routes.map((r) => target(r.event)), choices, edges };
}
