"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useViewer } from "@checkin/component-ui";
import { POLL_IDLE_STOP_MS, usePolling } from "@/hooks/usePolling";
import { useLoad } from "@/lib/api";
import { NAV_COUNTS_EVENT } from "@/lib/nav-refresh";
import type { TodoCounts, TodoCountsResponse } from "@/lib/nav/todoCounts";

const REFRESH_MS = 60_000;

/** One cached read shared by every consumer. A reconnect waits for the timer, so an idle tab stays silent. */
function useCountsLoad(enabled: boolean) {
    const viewerId = useViewer()?.id ?? null;
    const load = useLoad<TodoCountsResponse>(enabled && viewerId !== null ? "/api/nav/todo-counts" : null, {
        expireOn401: false,
        reconnect: false,
    });
    return { ...load, viewerId };
}

/**
 * The nav todo counts, the same for every consumer (nav badge, sub-nav tabs, todo card).
 * Null until the first answer for the current viewer, when signed out, and when disabled.
 * The server answers for whoever holds the cookie, which another tab can change, so an
 * answer for anyone but the current viewer is not shown.
 */
export function useTodoCounts(enabled: boolean): TodoCounts | null {
    const { data, viewerId } = useCountsLoad(enabled);
    return data && data.personId === viewerId ? data : null;
}

/**
 * Keeps the counts current: re-reads them on a path change, every minute while the tab is
 * visible and in use, and on NAV_COUNTS_EVENT. Mounted once, in AppFrame, so each trigger
 * sends one request.
 */
export function useTodoCountsRefresh(enabled: boolean): void {
    const { reload } = useCountsLoad(enabled);
    const pathname = usePathname();
    const readPath = useRef(pathname);

    // A layout effect runs before a newly mounted consumer's own read, which then joins this one.
    useLayoutEffect(() => {
        if (readPath.current === pathname) return;
        readPath.current = pathname;
        void reload();
    }, [pathname, reload]);

    usePolling(() => void reload(), REFRESH_MS, { idleStopMs: POLL_IDLE_STOP_MS, fireOnMount: false });

    useEffect(() => {
        const onEvent = () => void reload();
        window.addEventListener(NAV_COUNTS_EVENT, onEvent);
        return () => window.removeEventListener(NAV_COUNTS_EVENT, onEvent);
    }, [reload]);
}
