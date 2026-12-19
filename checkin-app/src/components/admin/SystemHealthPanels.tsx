"use client";

import { useState, useEffect } from "react";
import { useSession } from "next-auth/react";
import { Anchor, Badge, Button, Card, Center, Code, Group, List, Loader, Stack, Text, TextInput, Title } from "@mantine/core";
import type { ConfigCheck } from "@/lib/configHealth";
import { LoadError, showError } from "@checkin/component-ui";
import { useLoad } from "@/lib/api";
import { dismissLabels, DISMISS_NOTE_MAX, unreadLine } from "@/lib/problemsLines";
import { mayRetry } from "@/lib/problemsRetryRoles";

type DailyStat = {
  date: string;
  count: number;
  median: number;
  p90: number;
  p99: number;
};

// A dependency-free SVG Line Chart Component
function SvgLineChart({ data }: { data: DailyStat[] }) {
  if (data.length === 0) return <Text c="dimmed">No data available.</Text>;

  const width = 800;
  const height = 400;
  const padding = 40;
  const graphWidth = width - padding * 2;
  const graphHeight = height - padding * 2;

  // Find max value to scale the Y axis
  const maxP99 = Math.max(...data.map(d => d.p99), 100); // minimum scale is 100ms
  const yMax = Math.ceil(maxP99 / 100) * 100 + 50; // Add some headroom

  const getX = (index: number) => padding + (index / (data.length - 1)) * graphWidth;
  const getY = (value: number) => height - padding - (value / yMax) * graphHeight;

  const createPath = (key: 'median' | 'p90' | 'p99') => {
    return data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i)} ${getY(d[key])}`).join(' ');
  };

  return (
    <Card withBorder radius="md" p="md" style={{ overflowX: 'auto' }}>
      <svg width="100%" height="auto" viewBox={`0 0 ${width} ${height}`} style={{ minWidth: '600px', display: 'block' }}>
        {/* Background Grid */}
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = padding + graphHeight * ratio;
          const val = Math.round(yMax * (1 - ratio));
          return (
            <g key={ratio}>
              <line x1={padding} y1={y} x2={width - padding} y2={y} stroke="var(--mantine-color-default-border)" strokeWidth="1" strokeDasharray="4,4" />
              <text x={padding - 10} y={y + 4} fill="var(--mantine-color-dimmed)" fontSize="12" textAnchor="end">{val}ms</text>
            </g>
          );
        })}

        {/* Data Lines */}
        <path d={createPath('median')} fill="none" stroke="#4ade80" strokeWidth="3" />
        <path d={createPath('p90')} fill="none" stroke="#facc15" strokeWidth="3" style={{ opacity: 0.8 }} />
        <path d={createPath('p99')} fill="none" stroke="#ef4444" strokeWidth="3" style={{ opacity: 0.8 }} />

        {/* Data Points and Tooltips (simulated via titles for simplicity) */}
        {data.map((d, i) => (
          <g key={i}>
            <circle cx={getX(i)} cy={getY(d.p99)} r="4" fill="#ef4444">
              <title>{d.date} - P99: {d.p99}ms ({d.count} scans)</title>
            </circle>
            <circle cx={getX(i)} cy={getY(d.p90)} r="4" fill="#facc15">
              <title>{d.date} - P90: {d.p90}ms ({d.count} scans)</title>
            </circle>
            <circle cx={getX(i)} cy={getY(d.median)} r="4" fill="#4ade80">
              <title>{d.date} - Median: {d.median}ms ({d.count} scans)</title>
            </circle>

            {/* X-Axis Labels (every 5 days to avoid crowding) */}
            {i % 5 === 0 && (
              <text x={getX(i)} y={height - 15} fill="var(--mantine-color-dimmed)" fontSize="12" textAnchor="middle">
                {d.date.substring(5)}
              </text>
            )}
          </g>
        ))}
      </svg>
      <Group justify="center" gap="xl" mt="md">
        <Group gap="xs"><Badge color="green" circle /> <Text size="sm">Median</Text></Group>
        <Group gap="xs"><Badge color="yellow" circle /> <Text size="sm">P90</Text></Group>
        <Group gap="xs"><Badge color="red" circle /> <Text size="sm">P99</Text></Group>
      </Group>
    </Card>
  );
}

type ConfigHealthPayload = { checks?: unknown; problems?: { items?: unknown; unread?: unknown; notices?: unknown }; cronJobs?: unknown };

/** GET /api/system-status/config-health, read once per page: every box here shares the one cached load, and a reload refreshes all of them. */
const useConfigHealth = () => useLoad<ConfigHealthPayload>('/api/system-status/config-health');

/**
 * System-config health — one row per check (Zoho e-sign, agreement PDF, webhook
 * secret, email). Fed by GET /api/system-status/config-health (admins + board only).
 * Green dot = configured/healthy (detail may note a dev-mock state); red = a real gap
 * whose detail names the env var to set. See lib/configHealth.ts.
 */
export function ConfigHealthBox() {
  const { data, error } = useConfigHealth();
  const checks = Array.isArray(data?.checks) ? (data.checks as ConfigCheck[]) : null;
  const failed = error !== null || (data !== null && checks === null);

  const openIssues = checks?.filter((c) => !c.ok).length ?? 0;

  return (
    <Card withBorder radius="md" padding="lg">
      <Group gap="sm" mb="md">
        <Title order={4}>Integration Config</Title>
        {openIssues > 0 && <Badge color="red" circle title={`${openIssues} config issue(s)`} />}
      </Group>

      {failed ? (
        <Text c="yellow">Unable to load config health.</Text>
      ) : !checks ? (
        <Text c="dimmed">Checking configuration…</Text>
      ) : (
        <List spacing="sm" listStyleType="none">
          {checks.map((c) => (
            <List.Item key={c.id}>
              <Group justify="space-between" wrap="nowrap" align="flex-start">
                <span>{c.label}</span>
                <Text c={c.ok ? 'green' : 'red'} fw={c.ok ? undefined : 700} ta="right">
                  ● {c.ok ? 'Configured' : 'NOT configured'}
                </Text>
              </Group>
              {c.href && !c.ok
                ? <Anchor href={c.href} size="xs">{c.detail}</Anchor>
                : <Text size="xs" c="dimmed">{c.detail}</Text>}
            </List.Item>
          ))}
        </List>
      )}
    </Card>
  );
}

// Mirrors Problem in lib/problems.ts (failedAt arrives JSON-serialized).
type StuckItem = { library: string; id: string; step: string; href: string | null; failedAt: string; expired?: boolean; detail?: string; alert?: boolean };
// Mirrors Notice in lib/problems.ts.
type Notice = { text: string; href: string | null };
type ProblemsData = { items: StuckItem[]; unread: string[]; notices: Notice[]; staleJobs: CronJob[]; failingJobs: CronJob[] };

/** The Problems box's lists from a config-health answer, or null when the answer lacks them. */
function problemsData({ problems, cronJobs }: ConfigHealthPayload): ProblemsData | null {
  if (!Array.isArray(problems?.items) || !Array.isArray(problems?.unread) || !Array.isArray(problems?.notices) || !Array.isArray(cronJobs)) return null;
  const jobs = cronJobs as CronJob[];
  return {
    items: problems.items as StuckItem[],
    unread: problems.unread as string[],
    notices: problems.notices as Notice[],
    staleJobs: jobs.filter((j) => j.stale),
    // Mirrors failingJob in lib/problems.ts: a late job is listed as late only.
    failingJobs: jobs.filter((j) => j.lastError && !j.stale),
  };
}

/**
 * The receipt flow's Problems list: the count lines (each library's own, failed email sends), every stuck item, oldest first,
 * with a link to its own page (which shows the error) or a line saying what it is and why, when it failed and its Retry and Dismiss buttons, then every scheduled job
 * that has not run on time or whose latest run reported failures (without the run's error text). From GET
 * /api/system-status/config-health; Retry and Retry all POST /api/system-status/problems/retry, Dismiss POST
 * /api/system-status/problems/dismiss, with a note asked for after the press: required for a failed step, optional for an alert, which
 * comes back after the next daily check while still true. A flagged address's button says Mark address good. An expired item offers Dismiss only, and so does an alert, whose line is red. An item
 * Retry dismissed unsent, because it is no longer owed, gets an information line saying why.
 */
export function ProblemsBox() {
  const { data: payload, error, reload: load } = useConfigHealth();
  const data = payload ? problemsData(payload) : null;
  const failed = error !== null || (payload !== null && data === null);

  const viewer = useSession().data?.user;
  const [retrying, setRetrying] = useState<{ done: number; total: number } | null>(null);
  const [retried, setRetried] = useState<{ summary: string; dismissed: string[] } | null>(null);
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [noting, setNoting] = useState<{ key: string; note: string } | null>(null);

  // One item at a time, in list order; a failed item stays listed after the refresh, and so does a 403 one, which stale session roles can still cause.
  // An item Retry dismissed unsent leaves the list, with a line saying why.
  const retry = async (items: StuckItem[]) => {
    let ok = 0;
    const dismissed: string[] = [];
    for (const [n, i] of items.entries()) {
      setRetrying({ done: n, total: items.length });
      const res = await fetch('/api/system-status/problems/retry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ library: i.library, step: i.step, id: i.id }),
      }).catch(() => null);
      const body: { results?: { ok?: unknown; dismissed?: unknown }[] } | null = res ? await res.json().catch(() => null) : null;
      const result = body?.results?.[0];
      if (result?.ok === true) ok += 1;
      else if (typeof result?.dismissed === 'string') dismissed.push(`Dismissed, not sent: ${result.dismissed} (${i.library}, ${i.step}: ${i.id})`);
    }
    const stillStuck = items.length - ok - dismissed.length;
    const dismissedPart = dismissed.length > 0 ? ` ${dismissed.length} dismissed, not sent;` : '';
    setRetried({ summary: `${ok} of ${items.length} retried;${dismissedPart} ${stillStuck} still stuck.`, dismissed });
    setRetrying(null);
    await load();
  };

  const dismiss = async (i: StuckItem, note: string) => {
    setDismissing(itemKey(i));
    const res = await fetch('/api/system-status/problems/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ library: i.library, step: i.step, id: i.id, ...(note.trim() ? { note } : {}) }),
    }).catch(() => null);
    const body: { results?: { ok?: unknown }[] } | null = res?.ok ? await res.json().catch(() => null) : null;
    if (body?.results?.[0]?.ok !== true) {
      showError(dismissFailure(res?.status ?? null), { key: `dismiss-${itemKey(i)}`, title: `Could not dismiss ${i.library}, ${i.step}: ${i.id}` });
    }
    setDismissing(null);
    setNoting(null);
    await load();
  };

  const busy = retrying !== null || dismissing !== null;
  const retryable = data ? data.items.filter((i) => mayRetry(viewer, i) && !i.expired && !i.alert) : [];
  const total = data ? data.items.length + data.staleJobs.length + data.failingJobs.length + data.unread.length + data.notices.length : 0;

  return (
    <Card withBorder radius="md" padding="lg">
      <Group gap="sm" mb="md">
        <Title order={4}>Problems</Title>
        {total > 0 && <Badge color="red">{total}</Badge>}
      </Group>

      {failed ? (
        <Text c="yellow">Unable to load the Problems list.</Text>
      ) : !data ? (
        <Text c="dimmed">Checking for problems…</Text>
      ) : total === 0 ? (
        <Text c="dimmed">Nothing is stuck.</Text>
      ) : (
        <Stack gap="sm">
        {retryable.length > 0 && (
          <Group gap="sm">
            <Button size="xs" variant="light" disabled={busy} onClick={() => retry(retryable)}>
              Retry all
            </Button>
            {retrying ? (
              <Text size="sm" c="dimmed">Retrying {retrying.done + 1} of {retrying.total}…</Text>
            ) : retried && (
              <Text size="sm" c="dimmed">{retried.summary}</Text>
            )}
          </Group>
        )}
        <List spacing="sm" listStyleType="none">
          {data.unread.map((library) => (
            <List.Item key={`unread-${library}`}>
              <Text c="yellow">{unreadLine(library)}</Text>
            </List.Item>
          ))}
          {data.notices.map((notice) => (
            <List.Item key={`notice-${notice.text}`}>
              {notice.href ? <Anchor href={notice.href} c="red">{notice.text}</Anchor> : <Text c="red">{notice.text}</Text>}
            </List.Item>
          ))}
          {data.items.map((i) => (
            <List.Item key={itemKey(i)}>
              <Group gap="xs">
                <Badge variant="light">{i.library}</Badge>
                <span>{i.step}</span>
                {i.href ? <Anchor href={i.href}><Code>{i.id}</Code></Anchor> : <Code>{i.id}</Code>}
                {i.expired && <Badge variant="light" color="gray">expired, can&apos;t be replayed</Badge>}
                {mayRetry(viewer, i) && !i.expired && !i.alert && (
                  <Button size="compact-xs" variant="subtle" disabled={busy} onClick={() => retry([i])}>
                    Retry
                  </Button>
                )}
                {mayRetry(viewer, i) && noting?.key !== itemKey(i) && (
                  <Button size="compact-xs" variant="subtle" color="gray" disabled={busy} onClick={() => setNoting({ key: itemKey(i), note: '' })}>
                    {dismissLabels(i).button}
                  </Button>
                )}
              </Group>
              {noting?.key === itemKey(i) && (
                <Group gap="xs" mt={4}>
                  <TextInput
                    size="xs"
                    w={320}
                    aria-label="Dismiss note"
                    placeholder={i.alert ? 'Note (optional): it comes back after the next daily check while still true' : 'Note: how it was handled'}
                    required={!i.alert}
                    maxLength={DISMISS_NOTE_MAX}
                    value={noting.note}
                    onChange={(e) => setNoting({ key: itemKey(i), note: e.currentTarget.value })}
                  />
                  <Button size="compact-xs" color="gray" disabled={busy || (!i.alert && !noting.note.trim())} loading={dismissing === itemKey(i)} onClick={() => dismiss(i, noting.note)}>
                    {dismissLabels(i).confirm}
                  </Button>
                  <Button size="compact-xs" variant="subtle" color="gray" disabled={busy} onClick={() => setNoting(null)}>
                    Cancel
                  </Button>
                </Group>
              )}
              {i.detail && <Text size={i.alert ? 'sm' : 'xs'} c={i.alert ? 'red' : undefined}>{i.detail}</Text>}
              <Text size="xs" c="dimmed" title={i.failedAt}>{i.alert ? 'Raised' : 'Failed'} {timeAgo(i.failedAt)}</Text>
            </List.Item>
          ))}
          {data.staleJobs.map((j) => (
            <List.Item key={`job-${j.job}`}>
              <Group gap="xs">
                <Badge variant="light" color="orange">scheduled job</Badge>
                <Code>{j.job}</Code>
              </Group>
              <Text size="xs" c="dimmed" title={j.lastSuccessAt ?? undefined}>Has not run on time; last ran {lastRan(j.lastSuccessAt)}</Text>
            </List.Item>
          ))}
          {data.failingJobs.map((j) => (
            <List.Item key={`failing-${j.job}`}>
              <Group gap="xs">
                <Badge variant="light" color="orange">scheduled job</Badge>
                <Code>{j.job}</Code>
              </Group>
              <Text size="xs" c="dimmed" title={j.lastErrorAt}>Last run reported failures {lastRan(j.lastErrorAt ?? j.lastSuccessAt)}</Text>
            </List.Item>
          ))}
        </List>
        </Stack>
      )}
      {!retrying && retried?.dismissed.map((line) => (
        <Text key={line} size="sm" c="blue" mt="sm">{line}</Text>
      ))}
    </Card>
  );
}

const itemKey = (i: StuckItem): string => `${i.library}-${i.step}-${i.id}`;

/** Why a Dismiss press failed, by the route's status; null when the request never reached the server. */
function dismissFailure(status: number | null): string {
  if (status === null) return "The server could not be reached. The item is still listed.";
  if (status === 404) return "It is no longer on the Problems list, so there was nothing to dismiss. The list has been refreshed.";
  if (status === 400) return "A failed step needs a note saying how it was handled. The item is still listed.";
  if (status === 403) return "You may not dismiss items in this step. Only the Board may dismiss it.";
  return `The server answered ${status}. The item is still listed.`;
}

// Mirrors CronJobStatus in lib/cronRuns.ts (its dates arrive JSON-serialized).
type CronJob = { job: string; lastSuccessAt: string | null; stale: boolean | null; lastError?: string; lastErrorAt?: string };

/** "3 hours ago" / "2 days ago" — coarse on purpose; the exact stamp is the title text. */
function timeAgo(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} days ago`;
}

/** When a job last ran, or "never" for one that has not completed a run. */
const lastRan = (iso: string | null | undefined): string => (iso ? timeAgo(iso) : 'never');

/**
 * Last successful run of each cron sweep, and its latest run's error text, from GET
 * /api/system-status/config-health (admins + board only). The schedule and the caller
 * live in a separate infra repo. A late or failing job is flagged in the Problems box,
 * not here, so this panel is the plain record behind it. See lib/cronRuns.ts.
 */
export function CronRunsBox() {
  const { data, error } = useConfigHealth();
  const jobs = Array.isArray(data?.cronJobs) ? (data.cronJobs as CronJob[]) : null;
  const failed = error !== null || (data !== null && jobs === null);

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="xs">Scheduled Jobs</Title>
      <Text size="sm" c="dimmed" mb="md">
        Last completed run of each nightly sweep, and what its latest run reported. A job that
        is late or whose latest run reported failures is listed under Problems.
      </Text>

      {failed ? (
        <Text c="yellow">Unable to load scheduled-job status.</Text>
      ) : !jobs ? (
        <Text c="dimmed">Checking scheduled jobs…</Text>
      ) : jobs.length === 0 ? (
        <Text c="dimmed">No cron run has been recorded yet.</Text>
      ) : (
        <List spacing="sm" listStyleType="none">
          {jobs.map((j) => (
            <List.Item key={j.job}>
              <Group justify="space-between" wrap="nowrap" align="flex-start">
                <Code>{j.job}</Code>
                <Text ta="right" title={j.lastSuccessAt ?? undefined}>{lastRan(j.lastSuccessAt)}</Text>
              </Group>
              {j.lastError && (
                <Text size="xs" c="dimmed">Last run: {j.lastError}</Text>
              )}
            </List.Item>
          ))}
        </List>
      )}
    </Card>
  );
}

// Mirrors DiagStep in api/finance-ops/s-read/diagnose/route.ts.
type DiagStep = { id: string; ok: boolean | null; detail: string; code?: string };

// Human labels for the diagnose route's stable step slugs.
const DIAG_LABELS: Record<string, string> = {
  "env": "Mirror env wiring",
  "mirror-read": "Mirror read (network → auth → DB → table → grant → rows)",
  "latest-run": "Latest daily read",
  "later-repair": "Repair run after it",
  "clock": "Timestamp sanity",
  "trigger-env": "Sync trigger env wiring",
  "trigger-invoke": "Sync trigger invoke (dry run)",
};

/**
 * On-demand deep probe of the s-read chain (docs/ops/shopify-mirror.md).
 * Deliberately NOT run on page load and never polled: every probe wakes the
 * scale-to-zero Aurora cluster, so it fires only on an explicit click. This is
 * the deep counterpart to ConfigHealthBox above, which stays presence-only.
 */
export function SReadDiagnosticsBox() {
  const [steps, setSteps] = useState<DiagStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState(false);

  const run = async () => {
    setRunning(true);
    setFailed(false);
    try {
      const res = await fetch('/api/finance-ops/s-read/diagnose');
      if (!res.ok) throw new Error();
      setSteps((await res.json()).steps as DiagStep[]);
    } catch {
      setSteps(null);
      setFailed(true);
    } finally {
      setRunning(false);
    }
  };

  return (
    <Card withBorder radius="md" padding="lg" id="shopify-reader">
      <Group justify="space-between" mb="md">
        <Title order={4}>Shopify Mirror (s-read) Diagnostics</Title>
        <Button size="xs" variant="light" onClick={run} loading={running}>Run diagnostics</Button>
      </Group>
      <Text size="sm" c="dimmed" mb={steps || failed ? "md" : 0}>
        Probes each link the payments page&apos;s sync status depends on and names the first
        broken one. Wakes the database cluster — run it when something is wrong, not on a timer.
      </Text>

      {failed && <Text c="red">Diagnostics failed to run — see the server log.</Text>}
      {steps && (
        <List spacing="sm" listStyleType="none">
          {steps.map((s) => (
            <List.Item key={s.id}>
              <Group justify="space-between" wrap="nowrap" align="flex-start">
                <span>{DIAG_LABELS[s.id] ?? s.id}</span>
                <Text c={s.ok === null ? 'dimmed' : s.ok ? 'green' : 'red'} fw={s.ok === false ? 700 : undefined} ta="right">
                  ● {s.ok === null ? 'Skipped' : s.ok ? 'OK' : 'FAIL'}
                </Text>
              </Group>
              <Text size="xs" c="dimmed">
                {s.detail}{s.code ? <> <Code>{s.code}</Code></> : null}
              </Text>
            </List.Item>
          ))}
        </List>
      )}
    </Card>
  );
}

type GithubCommit = {
  sha: string;
  html_url: string;
  commit: { message: string };
};

export function SystemVersionBox() {
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [commits, setCommits] = useState<GithubCommit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function checkVersion() {
      try {
        const localRes = await fetch('/api/system-status/kiosk-version');
        const localData = await localRes.json();
        const currentSha = localData.version;
        setCurrentVersion(currentSha);

        if (currentSha && currentSha !== 'dev') {
          const ghRes = await fetch('https://api.github.com/repos/innovationtreehouse/apps.checkin/commits/main');
          if (!ghRes.ok) throw new Error('Failed to fetch latest version from GitHub');

          const ghData = await ghRes.json();
          const latestSha = ghData.sha;
          setLatestVersion(latestSha);

          if (latestSha && currentSha !== latestSha && !latestSha.startsWith(currentSha)) {
            const compRes = await fetch(`https://api.github.com/repos/innovationtreehouse/apps.checkin/compare/${currentSha}...main`);
            if (compRes.ok) {
              const compData = await compRes.json();
              if (compData.commits) {
                setCommits(compData.commits);
              }
            }
          }
        }
      } catch (err) {
        console.error("Failed to check version:", err);
        setError("Unable to verify updates");
      } finally {
        setLoading(false);
      }
    }
    checkVersion();
  }, []);

  if (loading) {
    return (
      <Card withBorder radius="md" padding="lg">
        <Title order={4} mb="xs">System Version</Title>
        <Text c="dimmed">Checking for updates...</Text>
      </Card>
    );
  }

  const isMismatch = currentVersion && latestVersion && !latestVersion.startsWith(currentVersion) && currentVersion !== latestVersion;

  return (
    <Card withBorder radius="md" padding="lg">
      <Group gap="sm" mb="xs">
        <Title order={4}>System Version</Title>
        {isMismatch && <Badge color="red" circle title="Update Available" />}
      </Group>

      <Text c="dimmed" mb="md">
        Current launched version: <Code>{currentVersion?.substring(0, 7) || 'Unknown'}</Code>
      </Text>

      {error ? (
        <Text c="yellow">{error}</Text>
      ) : isMismatch ? (
        <Stack>
          <Text c="red" fw={700}>
            Update Available! (Latest: <Code>{latestVersion?.substring(0, 7)}</Code>)
          </Text>

          <Anchor
            href={`https://github.com/innovationtreehouse/apps.checkin/compare/${currentVersion}...main`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Upgrade Now
          </Anchor>

          {commits.length > 0 && (
            <Card withBorder radius="sm" p="md">
              <Title order={5} mb="xs">Summary of changes:</Title>
              <List size="sm" spacing="xs">
                {commits.map((c) => (
                  <List.Item key={c.sha}>
                    <Anchor href={c.html_url} target="_blank" rel="noopener noreferrer">
                      <Code>{c.sha.substring(0, 7)}</Code>
                    </Anchor>
                    {' - '}{c.commit.message.split('\n')[0]}
                  </List.Item>
                ))}
              </List>
            </Card>
          )}
        </Stack>
      ) : (
        <Text c="green" fw={700}>✓ System is up to date</Text>
      )}
    </Card>
  );
}

type HeartbeatRow = { metric: string; timestamp: string; value: number };
type ProtocolSeenRow = { keyFingerprint: string; protocolVersion: number; lastSeenAt: string };
type Heartbeat = { SystemMetricLog?: HeartbeatRow[]; KioskProtocolSeen?: ProtocolSeenRow[] };

const KEY_METRIC = "kiosk_key:";

const CLOCK_WARN_SECONDS = 30;

function clockLine(skewSeconds: number | undefined): string {
  if (skewSeconds === undefined) return "Kiosk clock: can't confirm, nothing recent to compare.";
  const off = Math.abs(skewSeconds);
  if (off < CLOCK_WARN_SECONDS) return "Kiosk clock agrees with the server.";
  const amount = off < 120 ? `${off}s` : `${Math.floor(off / 60)}m`;
  return `Kiosk clock is ${amount} ${skewSeconds > 0 ? "ahead of" : "behind"} the server. The server refuses kiosk requests more than 60s off, and scans queue until the clock is fixed.`;
}

export function KioskHeartbeatBox() {
  // No retry: this box reports health, and retries would hide a down server.
  const { data, error, reload } = useLoad<{ heartbeat?: Heartbeat }>("/api/system-status/kiosk-heartbeat", { retry: false });
  const rows = data ? data.heartbeat?.SystemMetricLog ?? [] : null;
  const protocolSeen = data?.heartbeat?.KioskProtocolSeen ?? [];
  const configuredKeys = new Set(
    (rows ?? []).filter((r) => r.metric.startsWith(KEY_METRIC)).map((r) => r.metric.slice(KEY_METRIC.length)),
  );

  const lastSeen = rows?.find((r) => r.metric === "kiosk_last_seen");
  const skew = rows?.find((r) => r.metric === "kiosk_clock_skew")?.value;
  const clockOff = skew !== undefined && Math.abs(skew) >= CLOCK_WARN_SECONDS;

  let body: string;
  if (!rows) body = "Checking…";
  else if (!lastSeen) body = "No kiosk request since this task started (stale during overnight curfew is expected).";
  else {
    const age = lastSeen.value;
    const minutes = Math.floor(age / 60);
    body = minutes < 1 ? `Kiosk last seen ${age}s ago` : `Kiosk last seen ${minutes}m ago`;
  }

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="xs">Kiosk last seen</Title>
      {error ? <LoadError what="kiosk last-seen" message={error} onRetry={reload} /> : <Text size="sm" c="dimmed">{body}</Text>}
      {rows && !error && (
        <Text size="sm" c={clockOff ? "red" : "dimmed"} fw={clockOff ? 700 : undefined}>{clockLine(skew)}</Text>
      )}
      {!error && protocolSeen.map((k) => (
        <Text key={k.keyFingerprint} size="sm" c="dimmed">
          Key <Code>{k.keyFingerprint}</Code>: protocol v{k.protocolVersion}, last seen{" "}
          <span title={k.lastSeenAt}>{timeAgo(k.lastSeenAt)}</span>
          {!configuredKeys.has(k.keyFingerprint) && " (key removed)"}
        </Text>
      ))}
      {!error && [...configuredKeys].filter((fp) => !protocolSeen.some((k) => k.keyFingerprint === fp)).map((fp) => (
        <Text key={fp} size="sm" c="dimmed">
          Key <Code>{fp}</Code>: not seen since recording began
        </Text>
      ))}
    </Card>
  );
}

export function BadgeScanChart() {
  const { data, error, reload } = useLoad<{ days?: DailyStat[] }>("/api/system-status/health");
  const stats = data?.days ?? null;

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4}>Badge Scan Response Times (Last 30 Days)</Title>
      <Text c="dimmed" size="sm" mb="lg">
        This graph displays the operational latency of the badge scanning system. Lower values
        indicate faster responses.
      </Text>

      {error ? (
        <LoadError what="metrics" message={error} onRetry={reload} />
      ) : !data ? (
        <Center py="xl"><Loader /></Center>
      ) : stats ? (
        <SvgLineChart data={stats} />
      ) : (
        <Center py="xl"><Text c="red">Failed to load metrics.</Text></Center>
      )}
    </Card>
  );
}

/** How many member households have no lead with an email, and unfinished programs a leader with none. */
export function LeadEmailBox() {
  const { data, error, reload } = useLoad<{ leadEmail?: { households: number; programs: number } }>("/api/system-status/health");
  const counts = data?.leadEmail;
  const row = (label: string, n: number) => (
    <List.Item>
      <Group justify="space-between">
        <span>{label}</span>
        <Text c={n === 0 ? "green" : "red"} fw={700}>{n}</Text>
      </Group>
    </List.Item>
  );

  return (
    <Card withBorder radius="md" padding="lg">
      <Title order={4} mb="md">Leads without an email</Title>
      {error ? (
        <LoadError what="lead email counts" message={error} onRetry={reload} />
      ) : !counts ? (
        <Text c="dimmed">Counting…</Text>
      ) : (
        <List spacing="xs" listStyleType="none">
          {row("Member households with no lead who has an email", counts.households)}
          {row("Unfinished programs whose leader has no email", counts.programs)}
        </List>
      )}
    </Card>
  );
}
