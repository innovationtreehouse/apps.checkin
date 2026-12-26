"use client";

import { Suspense, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { Alert, Badge, Box, Card, Center, Group, Loader, Text, Title } from "@mantine/core";
import { LoadError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";
import { useAutoCycle } from "../../../hooks/useAutoCycle";
import { usePolling, POLL_IDLE_STOP_MS } from "@/hooks/usePolling";
import { goesBy } from "@/lib/person/name";
import { ToolLevelBadge, toToolLevel, toolLevelDot } from "@/components/ToolLevelBadge";

import { PageLoader } from "@/components/ui/PageLoader";
import { useOrgTime } from "@/components/TimezoneProvider";

type ToolStatusLevel = "BASIC" | "DOF" | "CERTIFIED" | "INSTRUCTOR" | "MAY_CERTIFY_OTHERS";

type Person = {
  id: number;
  // The kiosk label, resolved server-side: the name the person goes by, a shortened surname
  // where two share it, else the email prefix; never the raw email.
  name: string;
  toolStatuses: {
    toolId: number;
    level: ToolStatusLevel;
  }[];
};

type Tool = {
  id: number;
  name: string;
};

type CertificationsResponse = { participants: Person[]; tools: Tool[]; building?: { reachable?: boolean } };

function isGrid(answer: unknown): answer is CertificationsResponse {
  return typeof answer === "object" && answer !== null && "participants" in answer && Array.isArray(answer.participants)
    && "tools" in answer && Array.isArray(answer.tools);
}

// Cert levels shown in the legend; the dot colors come from the regulated ToolLevelBadge.
const LEGEND_LEVELS: ToolStatusLevel[] = ["BASIC", "CERTIFIED", "DOF", "INSTRUCTOR", "MAY_CERTIFY_OTHERS"];

const subscribeToClock = (onTick: () => void) => {
  const timer = setInterval(onTick, 1000);
  return () => clearInterval(timer);
};
const currentMinute = () => Math.floor(Date.now() / 60000);
// The server render and hydration show no clock, so the time never mismatches.
const noMinute = () => null;

export default function KioskCertificationsDisplay() {
  return (
    <Suspense fallback={<PageLoader minHeight="100vh" />}>
      <KioskCertificationsInner />
    </Suspense>
  );
}

function KioskCertificationsInner() {
  const searchParams = useSearchParams();
  const limitToPresent = searchParams.get('limit_to_present') !== 'false';
  const sig = searchParams.get("sig");
  const ts = searchParams.get("ts");
  const nonce = searchParams.get("nonce");
  const isKioskMode = searchParams.get('mode') === 'kiosk' || !!sig;
  // A staff page that embeds the kiosk layout passes attended=true: someone is at the screen.
  const isUnattended = isKioskMode && searchParams.get('attended') !== 'true';
  const minute = useSyncExternalStore(subscribeToClock, currentMinute, noMinute);
  const currentTime = minute === null ? null : new Date(minute * 60000);
  const { formatTime } = useOrgTime();

  // A 401 here reaches a kiosk, which is never sent to sign in.
  const load = useLoad<unknown>(`/api/kioskdisplay/certifications?limit_to_present=${limitToPresent}`, {
    headers: sig && ts && nonce ? { "x-kiosk-signature": sig, "x-kiosk-timestamp": ts, "x-kiosk-nonce": nonce } : undefined,
    expireOn401: false,
  });
  const grid = isGrid(load.data) ? load.data : null;
  const participants = grid?.participants ?? [];
  const tools = grid?.tools ?? [];
  const { error, loading, reload } = load;
  // The kiosk proxy answers 204 while the building is known empty.
  const kioskResting = load.resting;
  const notUpToDate = grid !== null && (error !== null || load.retrying);
  // Off the kiosk, "present" is stated as fact only while the kiosk is reachable.
  const presenceConfirmed = grid?.building?.reachable === true;

  // An unattended wall display gets no input, so an idle stop would freeze it. On
  // the kiosk, the Pi's proxy answers these polls itself (204) while the building
  // is known empty. The load reads on mount, so the poll does not.
  usePolling(() => void reload(), 10000, { idleStopMs: isUnattended ? undefined : POLL_IDLE_STOP_MS, fireOnMount: false });

  const getColorForLevel = (level: ToolStatusLevel | undefined) =>
    level ? toolLevelDot(toToolLevel(level)) : "transparent";

  // Abbreviate tool name for kiosk: stack words vertically, shorten long words
  const compactToolName = (name: string) => {
    const MAX_WORD_LEN = 6;
    return name.split(/\s+/).map(word => (word.length > MAX_WORD_LEN ? word.slice(0, MAX_WORD_LEN - 1) + '.' : word));
  };

  // Sort by the name the row actually shows — the name each person goes by (name is
  // server-resolved, email-prefix included).
  const sortAlphabetically = (a: Person, b: Person) => {
    const firstA = goesBy(a).toLowerCase();
    const firstB = goesBy(b).toLowerCase();
    if (firstA !== firstB) return firstA.localeCompare(firstB);
    return a.name.localeCompare(b.name);
  };

  const sortedParticipants = [...participants].sort(sortAlphabetically);

  const { containerRef, visibleItems, currentPage, totalPages, isTransitioning } = useAutoCycle({
    items: sortedParticipants,
    intervalMs: 8000,
    rowHeight: 42,
    headerHeight: 42,
  });

  const cellBorder = '1px solid var(--mantine-color-default-border)';

  const renderVisitRow = (participant: Person, index: number) => (
    <tr key={participant.id} style={{ borderBottom: index % 2 === 1 ? '3px solid var(--mantine-color-default-border)' : cellBorder }}>
      <td style={{ padding: isKioskMode ? '0.5rem 0.75rem' : '0.75rem 1rem', position: 'sticky', left: 0, background: 'var(--mantine-color-body)', zIndex: 5, borderRight: cellBorder }}>
        <Text fw={isKioskMode ? 700 : 500} fz={isKioskMode ? '1.1rem' : undefined} truncate>
          {participant.name}
        </Text>
      </td>
      {tools.map((tool) => {
        const status = participant.toolStatuses.find(ts => ts.toolId === tool.id);
        const bgColor = getColorForLevel(status?.level);
        const opacity = status ? 0.8 : 1;

        return (
          <td key={tool.id} style={{ padding: 0, textAlign: 'center', borderRight: cellBorder, height: '100%' }}>
            <div style={{ width: '100%', height: '100%', minHeight: isKioskMode ? '36px' : '48px', background: bgColor, opacity }} />
          </td>
        );
      })}
    </tr>
  );

  return (
    <Box
      style={{
        // Kiosk renders bare (no AppShell) and fills the viewport via absolute
        // inset. In-app this lives inside AppShell.Main, where absolute inset
        // escapes over the header/navbar — so use normal flow with a height that
        // clears the 60px header + 28px footer + md padding.
        ...(isKioskMode
          ? { position: 'absolute' as const, inset: 0, height: '100%', cursor: 'none' }
          : { height: 'calc(100dvh - 120px)' }),
        minHeight: 0,
        padding: isKioskMode ? '1.5rem' : '2rem 1rem',
        overflow: 'hidden',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <Card withBorder radius="md" padding={isKioskMode ? 'xs' : 'md'} style={{ width: "100%", maxWidth: isKioskMode ? "100%" : 1200, margin: "0 auto", flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <Group justify="space-between" align="center" wrap="wrap" mb="md" style={{ flexShrink: 0 }}>
          <Group align="center" wrap="wrap">
            <Group align="center" wrap="wrap">
              <Title order={1} fz="clamp(1.5rem, 4vw, 2rem)">Live Certifications</Title>
              <Badge color={limitToPresent ? 'teal' : 'gray'} variant="light" size="lg">
                {!limitToPresent
                  ? `${participants.length} Total People`
                  : isKioskMode || presenceConfirmed
                    ? `${participants.length} People Present`
                    : `${participants.length} Checked In (unconfirmed)`}
              </Badge>
              {notUpToDate && <Text size="sm" c="dimmed">Not up to date</Text>}
            </Group>
            <Group gap="sm" align="center">
              <Text fw={700} size="sm">Legend:</Text>
              {LEGEND_LEVELS.map((lvl) => (
                <ToolLevelBadge key={lvl} level={toToolLevel(lvl)} short size="sm" />
              ))}
            </Group>
          </Group>
          {currentTime && (
            <Group align="center" gap="lg">
              {totalPages > 1 && (
                <Text fz="1.5rem" fw={600} c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {currentPage + 1} / {totalPages}
                </Text>
              )}
              <Text fz="clamp(2rem, 5vw, 3.5rem)" fw={700} lh={1} style={{ fontVariantNumeric: 'tabular-nums' }}>
                {formatTime(currentTime, { hour: "numeric", minute: "2-digit" })}
              </Text>
            </Group>
          )}
        </Group>

        {loading || (load.retrying && !grid) ? (
          <Center py="xl"><Loader /></Center>
        ) : error && !isKioskMode ? (
          <LoadError what="certifications" message={error} onRetry={() => void reload()} />
        ) : error && !grid ? (
          <Alert color="red">{error}</Alert>
        ) : !grid && kioskResting ? (
          <Center py="xl"><Text c="dimmed">Kiosk resting — zzz. Badge in to wake it.</Text></Center>
        ) : participants.length === 0 || tools.length === 0 ? (
          <Center py="xl"><Text c="dimmed">No {limitToPresent ? "active people" : "people"} found.</Text></Center>
        ) : (
          <div ref={containerRef} style={{ flex: 1, overflowX: 'hidden', borderRadius: 8, border: cellBorder, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
            <table style={{ borderCollapse: 'collapse', textAlign: 'left', width: '100%', tableLayout: isKioskMode ? 'fixed' : undefined }}>
              <thead style={{ position: 'sticky', top: 0, zIndex: 10 }}>
                <tr>
                  <th style={{ padding: isKioskMode ? '0.5rem 0.75rem' : '1rem', borderBottom: cellBorder, background: 'var(--mantine-color-default-hover)', position: 'sticky', left: 0, zIndex: 11, borderRight: cellBorder, verticalAlign: 'bottom', width: isKioskMode ? '12%' : 150, fontWeight: 700 }}>
                    Name
                  </th>
                  {tools.map((tool) => (
                    <th key={tool.id} style={{ borderBottom: cellBorder, borderRight: cellBorder, background: 'var(--mantine-color-default-hover)', fontSize: isKioskMode ? '0.8rem' : '0.875rem', fontWeight: 700, verticalAlign: 'bottom', padding: isKioskMode ? '0.4rem 0.2rem' : '0.5rem', textAlign: 'center', wordBreak: 'break-word', lineHeight: 1.2 }}>
                      {isKioskMode ? (
                        <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', lineHeight: 1.1 }}>
                          {compactToolName(tool.name).map((word, i) => <span key={i}>{word}</span>)}
                        </span>
                      ) : (
                        <span>{tool.name}</span>
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody style={{ opacity: isTransitioning ? 0 : 1, transition: 'opacity 0.5s ease-in-out' }}>
                {visibleItems.map((p, i) => renderVisitRow(p, i))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </Box>
  );
}
