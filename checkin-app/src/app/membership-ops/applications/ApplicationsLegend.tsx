"use client";

import { Alert, Group, UnstyledButton } from "@mantine/core";
import { ActiveFilterNotice, StatusFilterBadge } from "@/components/StatusFilter";
import { NOT_RENEWING, blockedCount, statusColor, statusLabel, type ProcessRow } from "./applicationRows";

export function ApplicationsLegend({ rows, active, toggle, clear, showArchived }: {
  rows: readonly ProcessRow[];
  active: string | null;
  toggle: (value: string) => void;
  clear: () => void;
  showArchived: boolean;
}) {
  const statusCounts = rows.reduce<Record<string, number>>((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
  if (statusCounts.BLOCKED) statusCounts.BLOCKED = blockedCount(rows);
  // The status-filter badges/notice are meaningless on the closed view (every
  // row is ARCHIVED) — the filter itself is ignored there too.
  const notRenewingCount = rows.filter((r) => r.notRenewing).length;

  return (
    <>
      {rows.length > 0 && !showArchived && (
        <>
          {statusCounts.BLOCKED > 0 && (
            // The message is the banner's button; a press bubbles to the banner's toggle.
            <Alert
              color="red"
              variant="light"
              fw={600}
              onClick={() => toggle("BLOCKED")}
              title="Click to filter to blocked applications"
              style={{ cursor: "pointer" }}
            >
              <UnstyledButton aria-pressed={active === "BLOCKED"} fz="inherit" lh="inherit" fw="inherit">
                🚨 {statusCounts.BLOCKED} application(s) blocked at
                background review — board attention needed.
              </UnstyledButton>
            </Alert>
          )}
          <Group gap="xs">
            {Object.entries(statusCounts).map(([status, count]) => (
              <StatusFilterBadge key={status} value={status} active={active} onToggle={toggle} color={statusColor(status)}>
                {statusLabel(status)}: {count}
              </StatusFilterBadge>
            ))}
            {notRenewingCount > 0 && (
              <StatusFilterBadge value={NOT_RENEWING} active={active} onToggle={toggle} color="gray">
                Not renewing: {notRenewingCount}
              </StatusFilterBadge>
            )}
          </Group>
        </>
      )}

      {!showArchived && <ActiveFilterNotice active={active} label={statusLabel} onClear={clear} />}
    </>
  );
}
