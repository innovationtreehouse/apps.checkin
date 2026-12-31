"use client";

import { useState } from 'react';
import { errorMessage, HttpError, LoadError, showError, showSuccess } from '@checkin/component-ui';
import { useRequireRole } from '@/hooks/useRequireRole';
import { api, useLoad } from '@/lib/api';
import { modals } from '@mantine/modals';
import { Alert, Anchor, Button, Card, Center, Group, Loader, Modal, Select, Stack, Table, Tabs, Text, TextInput, UnstyledButton } from '@mantine/core';
import { ToolLevelBadge, toToolLevel, toolLevelDot, toolLevelLabel } from '@/components/ToolLevelBadge';
import { ScrollableTabsList } from '@/components/ui/ScrollableTabsList';

import { PageLoader } from "@/components/ui/PageLoader";
import { personQueryMatcher } from "@/lib/searchId";
import { isSafetyGuideUrl } from "@/lib/safetyGuide";
import { CHECK_ACKNOWLEDGEMENT_CODE } from "@/lib/membership/positionCheckCode";
import { LAST_CERTIFIER_CODE } from "@/lib/shop/lastCertifierCode";
import { CERTIFIER_LEVEL, grantableToolLevels, type ToolLevelActor, type ToolLevelTarget } from "@/lib/shop/rules/toolLevel";
import { SYSADMIN_OR_BOARD, hasAnyRole } from "@/lib/nav/gates";

type Tool = {
  id: number;
  name: string;
  safetyGuide: string | null;
  _count?: { toolStatuses: number };
};

type Certification = {
  personId: number;
  toolId: number;
  level: "BASIC" | "DOF" | "CERTIFIED" | "INSTRUCTOR" | "MAY_CERTIFY_OTHERS";
  person?: { id: number; name: string | null };
  tool?: { id: number; name: string };
};

// email is omitted for certifiers (security policy strips pii from their view);
// only admins/board receive it. Treat as optional everywhere it's read.
type Member = { id: number; name: string | null; email?: string };

type Tab = 'tools' | 'person' | 'all';

// Lowest level first, the same rank order the certifications route enforces.
const LEVEL_OPTIONS: { value: Certification["level"]; label: string }[] = [
  { value: 'BASIC', label: 'Basic' },
  { value: 'CERTIFIED', label: 'Certified' },
  { value: 'DOF', label: 'DoF' },
  { value: 'INSTRUCTOR', label: 'Instructor' },
  { value: 'MAY_CERTIFY_OTHERS', label: 'Certifier' },
];

const personLabel = (p: Member) => p.name ?? p.email ?? `#${p.id}`;

type Grant = { toolName: string; userName: string; newLevel: string; payload: Record<string, unknown> };

/** The dialog for a warning the route answers with, and the field that acknowledges it; null for any other error. */
function grantWarning(code: string | null, grant: Grant) {
  if (code === CHECK_ACKNOWLEDGEMENT_CODE) return { field: 'acknowledgeCheck', title: `${grant.userName} isn't current on their background check`, confirm: 'Got it' };
  if (code === LAST_CERTIFIER_CODE) return { field: 'acknowledgeLastCertifier', title: `${grant.toolName} will have no working certifier`, confirm: 'Lower anyway' };
  return null;
}

/** Why the actor may set no level for this person, when it takes more than the field's placeholder to say. */
function noLevelReason(actor: ToolLevelActor, target: ToolLevelTarget): string | null {
  if (target.current === CERTIFIER_LEVEL) return "Only the Board can change the level of a certifier.";
  if (grantableToolLevels({ ...actor, callerIsCertifier: true }, target).length) return "Only a certifier on this tool can lower this person's level.";
  return null;
}

/** Offers only the tools and levels the certifications route accepts from the actor; renders nothing when there is no such tool. */
function GrantForm({
  tools, members, inactiveHolders = [], certs, actorOn, prefillToolId, prefillMemberId, saving, setSaving,
}: {
  tools: Tool[];
  members: Member[];
  // People who hold a level on the tool while their household isn't an active member.
  inactiveHolders?: Member[];
  // Every level held on the prefilled tool, or by the prefilled person.
  certs: Certification[];
  actorOn: (toolId: number) => ToolLevelActor;
  prefillToolId?: number;
  prefillMemberId?: number;
  saving: boolean;
  setSaving: (v: boolean) => void;
}) {
  const [toolId, setToolId] = useState(prefillToolId?.toString() ?? "");
  const [memberId, setMemberId] = useState(prefillMemberId?.toString() ?? "");
  const [level, setLevel] = useState("CERTIFIED");
  const [confirm, setConfirm] = useState<Grant | null>(null);

  const grantableTools = tools.filter(t =>
    (prefillToolId === undefined || t.id === prefillToolId)
    && grantableToolLevels(actorOn(t.id), { current: undefined, targetIsActiveMember: true }).length > 0);
  if (grantableTools.length === 0) return null;

  const selectedTool = grantableTools.find(t => t.id === parseInt(toolId));
  const inactiveHolder = inactiveHolders.find(h => h.id === parseInt(memberId));
  const selectedMember = inactiveHolder ?? members.find(m => m.id === parseInt(memberId));

  const actor = selectedTool && actorOn(selectedTool.id);
  const target: ToolLevelTarget = {
    current: certs.find(c => c.toolId === selectedTool?.id && c.personId === selectedMember?.id)?.level,
    targetIsActiveMember: !inactiveHolder,
  };
  const grantable = actor ? grantableToolLevels(actor, target) : [];
  const levelOptions = LEVEL_OPTIONS.filter(o => grantable.includes(o.value));
  const selectedLevel = levelOptions.find(o => o.value === level);
  const reason = actor && !grantable.length ? noLevelReason(actor, target) : null;

  const initiate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!toolId || !memberId || !selectedLevel) return;
    setConfirm({
      toolName: selectedTool?.name ?? '?',
      userName: selectedMember ? personLabel(selectedMember) : '?',
      newLevel: selectedLevel.label,
      payload: { toolId: parseInt(toolId), personId: parseInt(memberId), level: selectedLevel.value },
    });
  };

  const save = async (grant: Grant) => {
    setSaving(true);
    try {
      await api('/api/shop/certifications', { method: 'POST', body: JSON.stringify(grant.payload) });
      showSuccess(`Certification updated for ${grant.userName} on ${grant.toolName}.`);
      setMemberId(prefillMemberId?.toString() ?? "");
      setToolId(prefillToolId?.toString() ?? "");
      setConfirm(null);
    } catch (e) {
      const warning = e instanceof HttpError ? grantWarning(e.code, grant) : null;
      if (warning && !grant.payload[warning.field]) {
        setConfirm(null);
        modals.openConfirmModal({
          title: warning.title,
          children: <Text size="sm">{errorMessage(e)}</Text>,
          labels: { confirm: warning.confirm, cancel: 'Cancel' },
          onConfirm: () => save({ ...grant, payload: { ...grant.payload, [warning.field]: true } }),
        });
        return;
      }
      showError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <form onSubmit={initiate}>
        <Group align="flex-end" gap="sm" wrap="wrap">
          {!prefillToolId && (
            <Select
              label="Tool" required style={{ flex: '1 1 180px' }}
              placeholder="-- Tool --"
              value={toolId} onChange={(v) => setToolId(v ?? "")}
              data={grantableTools.map(t => ({ value: String(t.id), label: t.name }))}
            />
          )}
          {!prefillMemberId && (
            <Select
              label="Person" required style={{ flex: '1 1 180px' }} searchable
              placeholder="-- Person --"
              value={memberId} onChange={(v) => setMemberId(v ?? "")}
              data={[
                ...members.map(m => ({ value: String(m.id), label: personLabel(m) })),
                ...inactiveHolders.map(h => ({ value: String(h.id), label: `${personLabel(h)} (household not active)` })),
              ]}
            />
          )}
          <Select
            label="Level" w={150} allowDeselect={false}
            placeholder={actor && !grantable.length && !reason ? "No lower level" : "-- Level --"}
            disabled={levelOptions.length === 0}
            value={selectedLevel?.value ?? null} onChange={(v) => setLevel(v ?? "CERTIFIED")}
            data={levelOptions}
          />
          <Button type="submit" disabled={saving || !selectedLevel}>Grant</Button>
        </Group>
        {reason && <Text size="sm" c="dimmed" mt="xs">{reason}</Text>}
      </form>

      <Modal opened={!!confirm} onClose={() => setConfirm(null)} title="Confirm Certification" centered>
        <Text mb="lg">
          Grant <strong>{confirm?.newLevel}</strong> on <strong>{confirm?.toolName}</strong> to <strong>{confirm?.userName}</strong>?
        </Text>
        <Group grow>
          <Button variant="default" onClick={() => setConfirm(null)}>Cancel</Button>
          <Button onClick={() => confirm && save(confirm)} disabled={saving} loading={saving}>Confirm</Button>
        </Group>
      </Modal>
    </>
  );
}

// ---- Tools tab ----

function ToolsTab({ tools, members, isSysAdminOrBoard, actorOn }: {
  tools: Tool[];
  // Null until the active-member list loads.
  members: Member[] | null;
  isSysAdminOrBoard: boolean;
  actorOn: (toolId: number) => ToolLevelActor;
}) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const { data: certsAnswer, error: certsError, reload: reloadCerts } = useLoad<Certification[]>(expanded === null ? null : `/api/shop/certifications?toolId=${expanded}`);
  const certs = certsAnswer ?? [];
  // Without the active-member list, nobody can be told apart as inactive.
  const activeIds = members && new Set(members.map(m => m.id));
  const inactiveHolders = activeIds
    ? certs.filter(c => !activeIds.has(c.personId)).map(c => ({ id: c.personId, name: c.person?.name ?? null }))
    : [];
  const [editingGuide, setEditingGuide] = useState<{ id: number; value: string } | null>(null);
  const [savingGuide, setSavingGuide] = useState(false);
  const [renaming, setRenaming] = useState<{ id: number; current: string; value: string } | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [grantSaving, setGrantSaving] = useState(false);
  const [search, setSearch] = useState("");

  const toggle = (toolId: number) => setExpanded(expanded === toolId ? null : toolId);

  const saveGuide = async () => {
    if (!editingGuide) return;
    setSavingGuide(true);
    try {
      await api(`/api/shop/tools/${editingGuide.id}`, { method: 'PATCH', body: JSON.stringify({ safetyGuide: editingGuide.value }) });
      showSuccess("Safety guide updated.");
      setEditingGuide(null);
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSavingGuide(false);
    }
  };

  const newName = renaming?.value.trim() ?? '';
  const canSaveName = !!renaming && newName !== '' && newName !== renaming.current && !savingName;

  const saveName = async () => {
    if (!renaming || !canSaveName) return;
    setSavingName(true);
    try {
      await api(`/api/shop/tools/${renaming.id}`, { method: 'PATCH', body: JSON.stringify({ name: newName }) });
      showSuccess("Tool renamed.");
      setRenaming(null);
    } catch (e) {
      showError(errorMessage(e));
    } finally {
      setSavingName(false);
    }
  };

  const filtered = tools.filter(t => t.name.toLowerCase().includes(search.toLowerCase()));

  return (
    <div>
      <Group mb="md" align="center" wrap="wrap">
        <TextInput placeholder="Search tools..." value={search} onChange={e => setSearch(e.currentTarget.value)} style={{ flex: '1 1 220px' }} />
      </Group>

      {filtered.length === 0 && <Text c="dimmed">No tools match.</Text>}

      <Stack gap="xs">
        {filtered.map((tool) => {
          const isOpen = expanded === tool.id;
          return (
            <Card key={tool.id} withBorder radius="md" padding={0} style={isOpen ? { borderColor: 'var(--mantine-color-cyan-5)' } : undefined}>
              {/* The row holds other controls, so the name is its button; a press bubbles to the row's toggle. */}
              <Group gap="md" p="md" wrap="wrap" style={{ cursor: 'pointer' }} onClick={() => toggle(tool.id)}>
                <UnstyledButton aria-expanded={isOpen} style={{ flex: '1 1 160px', minWidth: 120 }}>
                  <Text fw={600} c={isOpen ? 'cyan' : undefined}>{tool.name}</Text>
                </UnstyledButton>
                <Text size="sm" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{tool._count?.toolStatuses ?? '?'} certified</Text>
                {isSafetyGuideUrl(tool.safetyGuide) ? (
                  <Anchor href={tool.safetyGuide} target="_blank" rel="noopener noreferrer" size="sm" onClick={(e) => e.stopPropagation()}>Safety Guide ↗</Anchor>
                ) : tool.safetyGuide ? (
                  <Text size="sm" c="orange">{tool.safetyGuide} (not a valid link; edit the guide)</Text>
                ) : (
                  <Text size="sm" c="dimmed">No guide</Text>
                )}
                {isSysAdminOrBoard && (
                  <Button size="compact-xs" variant="default" onClick={(e) => { e.stopPropagation(); setEditingGuide({ id: tool.id, value: tool.safetyGuide ?? '' }); }}>
                    Edit guide
                  </Button>
                )}
                {isSysAdminOrBoard && (
                  <Button size="compact-xs" variant="default" onClick={(e) => { e.stopPropagation(); setRenaming({ id: tool.id, current: tool.name, value: tool.name }); }}>
                    Rename
                  </Button>
                )}
                <Text c="dimmed" size="sm">{isOpen ? '▲' : '▼'}</Text>
              </Group>

              {isOpen && (
                <Card.Section withBorder p="md">
                  {certsError && <LoadError what="certifications" message={certsError} onRetry={reloadCerts} />}
                  {certsAnswer === null ? (!certsError && <Center py="sm"><Loader size="sm" /></Center>) : (
                    <>
                      <Text fw={600} size="sm" c="dimmed" mb="sm">Certified Treehouse Members</Text>
                      {certs.length === 0 ? (
                        <Text c="dimmed" size="sm">No certifications yet.</Text>
                      ) : (
                        <Stack gap={6} mb="md">
                          {certs.map((c) => (
                            <Group key={`${c.personId}-${c.toolId}`} justify="space-between" p="xs" style={{ borderRadius: 6, background: 'var(--mantine-color-default-hover)' }}>
                              <Text size="sm">{c.person?.name ?? 'Unnamed'}</Text>
                              <ToolLevelBadge level={toToolLevel(c.level)} />
                            </Group>
                          ))}
                        </Stack>
                      )}
                      <GrantForm tools={tools} members={members ?? []} inactiveHolders={inactiveHolders} prefillToolId={tool.id}
                        certs={certs} actorOn={actorOn}
                        saving={grantSaving} setSaving={setGrantSaving} />
                    </>
                  )}
                </Card.Section>
              )}
            </Card>
          );
        })}
      </Stack>

      <Modal opened={!!editingGuide} onClose={() => setEditingGuide(null)} title="Edit Safety Guide URL" centered>
        <TextInput type="url" placeholder="https://..." value={editingGuide?.value ?? ''} onChange={e => editingGuide && setEditingGuide({ ...editingGuide, value: e.currentTarget.value })} mb="md" />
        <Group grow>
          <Button variant="default" onClick={() => setEditingGuide(null)}>Cancel</Button>
          <Button onClick={saveGuide} disabled={savingGuide} loading={savingGuide}>Save</Button>
        </Group>
      </Modal>

      <Modal opened={!!renaming} onClose={() => setRenaming(null)} title="Rename Tool" centered>
        <TextInput label="Tool name" value={renaming?.value ?? ''} onChange={e => renaming && setRenaming({ ...renaming, value: e.currentTarget.value })} mb="md" />
        <Group grow>
          <Button variant="default" onClick={() => setRenaming(null)}>Cancel</Button>
          <Button onClick={saveName} disabled={!canSaveName} loading={savingName}>Save</Button>
        </Group>
      </Modal>
    </div>
  );
}

// ---- By Person tab ----

function PersonTab({ members, tools, actorOn }: { members: Member[]; tools: Tool[]; actorOn: (toolId: number) => ToolLevelActor }) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const { data: certsAnswer, error: certsError, reload: reloadCerts } = useLoad<Certification[]>(expanded === null ? null : `/api/shop/certifications?personId=${expanded}`);
  const certs = certsAnswer ?? [];
  const [search, setSearch] = useState("");
  const [grantSaving, setGrantSaving] = useState(false);

  const toggle = (memberId: number) => setExpanded(expanded === memberId ? null : memberId);

  const filtered = members.filter(personQueryMatcher(search));

  return (
    <div>
      <TextInput placeholder="Search people by name, email, or ID..." value={search} onChange={e => setSearch(e.currentTarget.value)} mb="md" />

      {filtered.length === 0 && <Text c="dimmed">No people match.</Text>}

      <Stack gap="xs">
        {filtered.map((member) => {
          const isOpen = expanded === member.id;
          return (
            <Card key={member.id} withBorder radius="md" padding={0} style={isOpen ? { borderColor: 'var(--mantine-color-cyan-5)' } : undefined}>
              <UnstyledButton display="block" w="100%" p="md" style={{ outlineOffset: -2 }} aria-expanded={isOpen} onClick={() => toggle(member.id)}>
                <Group gap="md" wrap="nowrap">
                  <div style={{ flex: 1, overflow: 'hidden' }}>
                    <Text fw={600} c={isOpen ? 'cyan' : undefined} truncate>{member.name ?? 'Unnamed'}</Text>
                  </div>
                  <Text c="dimmed" size="sm" aria-hidden>{isOpen ? '▲' : '▼'}</Text>
                </Group>
              </UnstyledButton>

              {isOpen && (
                <Card.Section withBorder p="md">
                  {certsError && <LoadError what="certifications" message={certsError} onRetry={reloadCerts} />}
                  {certsAnswer === null ? (!certsError && <Center py="sm"><Loader size="sm" /></Center>) : (
                    <>
                      <Text fw={600} size="sm" c="dimmed" mb="sm">Tool certifications</Text>
                      {certs.length === 0 ? (
                        <Text c="dimmed" size="sm">No certifications.</Text>
                      ) : (
                        <Stack gap={6} mb="md">
                          {certs.map((c) => (
                            <Group key={`${c.personId}-${c.toolId}`} justify="space-between" p="xs" style={{ borderRadius: 6, background: 'var(--mantine-color-default-hover)' }}>
                              <Text size="sm">{c.tool?.name ?? 'Unknown Tool'}</Text>
                              <ToolLevelBadge level={toToolLevel(c.level)} />
                            </Group>
                          ))}
                        </Stack>
                      )}
                      <GrantForm tools={tools} members={members} prefillMemberId={member.id}
                        certs={certs} actorOn={actorOn}
                        saving={grantSaving} setSaving={setGrantSaving} />
                    </>
                  )}
                </Card.Section>
              )}
            </Card>
          );
        })}
      </Stack>
    </div>
  );
}

// ---- All Assignments tab ----

function AllTab({ tools }: { tools: Tool[] }) {
  const { data, error, reload } = useLoad<Certification[]>('/api/shop/certifications?all=true');
  const certs = data ?? [];
  const [search, setSearch] = useState("");

  const loadError = error && <LoadError what="assignments" message={error} onRetry={reload} />;
  if (data === null) return loadError || <Center py="md"><Loader /></Center>;

  const s = search.toLowerCase();

  // Build the person×tool matrix from the flat cert list.
  const memberMap = new Map<number, string>();
  const toolMap = new Map<number, string>();
  const cell = new Map<string, Certification>(); // `${personId}-${toolId}` -> cert
  // Seed all tools so columns show even with zero assignments.
  for (const t of tools) toolMap.set(t.id, t.name);
  for (const c of certs) {
    if (c.person) memberMap.set(c.person.id, c.person.name ?? 'Unnamed');
    if (c.tool) toolMap.set(c.tool.id, c.tool.name);
    cell.set(`${c.personId}-${c.toolId}`, c);
  }
  const byName = (a: [number, string], b: [number, string]) => a[1].localeCompare(b[1]);
  const allMembers = [...memberMap].sort(byName);
  const allTools = [...toolMap].sort(byName);

  // ponytail: one search box, intuitive narrowing — matched tools narrow columns,
  // matched members narrow rows; if neither side matches, that axis stays full.
  const mMembers = allMembers.filter(([, n]) => n.toLowerCase().includes(s));
  const mTools = allTools.filter(([, n]) => n.toLowerCase().includes(s));
  const rows = !s ? allMembers : (mMembers.length ? mMembers : allMembers);
  const cols = !s ? allTools : (mTools.length ? mTools : allTools);

  const DOT = 22;       // dot diameter — matches the height of the labeled badge blob
  const COL = 52;       // tool column width; also sets diagonal-label spacing
  const HEAD_H = 150;   // header height reserved for the 45° tool labels
  const MEMBER_W = 180; // fixed width for the member-name column
  const BORDER = '1px solid var(--mantine-color-default-border)'; // body-only column separators
  // The rightmost labels rise up-right past the last column; reserve a trailing
  // spacer column sized to the longest label's horizontal reach so they stay inside
  // the table border. ~6.8px/char at 12px/600, projected onto x via /√2.
  const maxLen = cols.reduce((m, [, n]) => Math.max(m, n.length), 0);
  const SPACER = Math.ceil((maxLen * 6.8 + 12) / 1.414);
  const dotCount = rows.reduce((n, [uid]) =>
    n + cols.reduce((m, [tid]) => m + (cell.has(`${uid}-${tid}`) ? 1 : 0), 0), 0);

  return (
    <div>
      {loadError}
      <Group justify="space-between" align="center" mb="md" wrap="wrap">
        <TextInput placeholder="Filter by tool or person..." value={search} onChange={e => setSearch(e.currentTarget.value)} style={{ flex: '1 1 220px' }} />
        <Text size="sm" c="dimmed">{dotCount} assignment{dotCount !== 1 ? 's' : ''}</Text>
      </Group>

      {rows.length === 0 || cols.length === 0 ? (
        <Text c="dimmed">No assignments found.</Text>
      ) : (
        // Self-contained scroll box: header sticks to the box top (offset 0),
        // rows scroll vertically and tools scroll horizontally inside it.
        <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 240px)' }}>
          <Table
            striped
            highlightOnHover
            withTableBorder
            stickyHeader
            verticalSpacing={6}
            style={{ width: 'max-content' }}
          >
            {/* opaque header backdrop so scrolled rows don't show through the sticky header */}
            <Table.Thead style={{ background: 'var(--mantine-color-body)' }}>
              <Table.Tr>
                <Table.Th style={{ width: MEMBER_W, verticalAlign: 'bottom', whiteSpace: 'nowrap', background: 'transparent' }}>Person</Table.Th>
                {cols.map(([tid, name]) => (
                  // Each label anchored at its column's bottom-center and rotated -45°
                  // around that point → parallel diagonals, evenly spaced by COL, no overlap.
                  <Table.Th key={tid} style={{ height: HEAD_H, padding: 0, width: COL, verticalAlign: 'bottom', overflow: 'visible', background: 'transparent' }}>
                    <div style={{ position: 'relative', height: HEAD_H, width: COL, overflow: 'visible' }}>
                      <span
                        title={name}
                        style={{
                          position: 'absolute', bottom: 6, left: '50%', zIndex: 1,
                          transformOrigin: 'left bottom',
                          transform: 'rotate(-45deg)',
                          whiteSpace: 'nowrap',
                          borderBottom: '1px solid var(--mantine-color-gray-4)',
                          paddingBottom: 2, fontWeight: 600, fontSize: 12, lineHeight: 1,
                        }}
                      >
                        {name}
                      </span>
                    </div>
                  </Table.Th>
                ))}
                <Table.Th style={{ width: SPACER, padding: 0, background: 'transparent' }} aria-hidden />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map(([uid, mname]) => (
                <Table.Tr key={uid}>
                  <Table.Td fw={500} style={{ width: MEMBER_W, whiteSpace: 'nowrap', borderRight: BORDER }}>{mname}</Table.Td>
                  {cols.map(([tid]) => {
                    const c = cell.get(`${uid}-${tid}`);
                    const lvl = c ? toToolLevel(c.level) : null;
                    return (
                      <Table.Td key={tid} style={{ textAlign: 'center', padding: 2, width: COL, borderRight: BORDER }}>
                        {lvl && (
                          <span
                            title={`${mname} · ${toolMap.get(tid)} — ${toolLevelLabel(lvl)}`}
                            style={{
                              display: 'inline-block', verticalAlign: 'middle',
                              width: DOT, height: DOT, borderRadius: '50%',
                              background: toolLevelDot(lvl),
                            }}
                          />
                        )}
                      </Table.Td>
                    );
                  })}
                  <Table.Td style={{ width: SPACER }} aria-hidden />
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </div>
      )}
    </div>
  );
}

// ---- Embeddable panel (no outer Container/header) ----

export function ToolManagementPanel() {
  const { user, loading: authLoading, ready } = useRequireRole([]);

  const [tab, setTab] = useState<Tab>('tools');
  const { data: toolsAnswer, error: toolsError, reload: reloadTools } = useLoad<Tool[]>(ready ? '/api/shop/tools' : null);
  const { data: membersAnswer, error: membersError, reload: reloadMembers } = useLoad<{ orgMembers?: Member[] }>(ready ? '/api/shop/org-members' : null);
  const tools = toolsAnswer ?? [];
  const members = membersAnswer?.orgMembers ?? [];

  if ((toolsAnswer === null && !toolsError) || (membersAnswer === null && !membersError) || authLoading) {
    return <PageLoader minHeight="40vh" />;
  }

  // Role gate stays inline: this renders a Forbidden alert (not a redirect),
  // so useRequireRole can only own the generic sign-in gate above.
  const isSysAdminOrBoard = hasAnyRole(user, SYSADMIN_OR_BOARD);

  const isKeyholder = user?.isKeyholder;
  const hasCertifierAuth = (user?.toolStatuses ?? []).some((ts: { level?: string }) => ts.level === 'MAY_CERTIFY_OTHERS');
  const mayCertify = isSysAdminOrBoard || hasCertifierAuth;
  const canSeeAll = mayCertify || isKeyholder;
  const actorOn = (toolId: number): ToolLevelActor => ({
    callerIsCertifier: (user?.toolStatuses ?? []).some(ts => ts.toolId === toolId && ts.level === CERTIFIER_LEVEL),
    isSysadminOrBoard: isSysAdminOrBoard,
    isBoardMember: !!user?.isBoardMember,
  });

  if (!mayCertify && !isSysAdminOrBoard) {
    return (
      <Alert color="red">Forbidden: You require the Admin, Board Member, or Certifier role.</Alert>
    );
  }

  return (
    <>
    {toolsError && <LoadError what="tools" message={toolsError} onRetry={reloadTools} />}
    {membersError && <LoadError what="people" message={membersError} onRetry={reloadMembers} />}
    <Tabs value={tab} onChange={(v) => setTab(v as Tab)} keepMounted={false}>
      <ScrollableTabsList mb="md">
        <Tabs.Tab value="tools">All Tools</Tabs.Tab>
        <Tabs.Tab value="person">By Person</Tabs.Tab>
        {canSeeAll && <Tabs.Tab value="all">All Assignments</Tabs.Tab>}
      </ScrollableTabsList>

      <Tabs.Panel value="tools">
        {toolsAnswer !== null && <ToolsTab tools={tools} members={membersAnswer && members} isSysAdminOrBoard={isSysAdminOrBoard} actorOn={actorOn} />}
      </Tabs.Panel>
      <Tabs.Panel value="person">
        {membersAnswer !== null && <PersonTab members={members} tools={tools} actorOn={actorOn} />}
      </Tabs.Panel>
      {canSeeAll && (
        <Tabs.Panel value="all">
          <AllTab tools={tools} />
        </Tabs.Panel>
      )}
    </Tabs>
    </>
  );
}
