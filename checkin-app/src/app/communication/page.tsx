"use client";

import { useState, useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { Card, Checkbox, Stack, Text, Title, Tooltip } from '@mantine/core';
import { PageContainer } from '@/components/ui/PageContainer';
import { errorMessage, LoadError, showError } from "@checkin/component-ui";
import { api, useLoad } from "@/lib/api";
import { useSeedForm } from "@/hooks/useSeedForm";

import { PageLoader } from "@/components/ui/PageLoader";
const OPTIONS = [
  { key: 'emailCheckinReceipts', label: 'Email me when I check in or out' },
  { key: 'emailDependentCheckins', label: 'Email me realtime receipts when my family members check in/out' },
  { key: 'notifyNewPrograms', label: 'Notify me when a new program is announced' },
  { key: 'emailPurchaseOutcomes', label: 'Email me about my receipts and reimbursements' },
  { key: 'emailHandEnrollments', label: 'Email me when the Board or finance confirms a program place by hand' },
] as const;

interface Profile {
  notificationSettings?: {
    emailCheckinReceipts?: boolean;
    emailDependentCheckins?: boolean;
    notifyNewPrograms?: boolean;
    emailPurchaseOutcomes?: boolean;
    emailHandEnrollments?: boolean;
  } | null;
}

export default function CommunicationPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const hasEmail = !!session?.user?.email;
  const isLead = session?.user?.householdLead === true;
  const isYouth = session?.user?.ageBand === 'youth';
  // Boxes for emails this person is never sent. A youth's own enrollments are emailed only to their
  // household's leads, so a youth is sent one only as a lead, about someone else.
  const hidden: Partial<Record<(typeof OPTIONS)[number]['key'], boolean>> = {
    emailDependentCheckins: !isLead,
    emailHandEnrollments: isYouth && !isLead,
  };
  const options = OPTIONS.filter((opt) => !hidden[opt.key]);

  const [settings, setSettings] = useState({
    emailCheckinReceipts: false,
    emailDependentCheckins: false,
    notifyNewPrograms: true,
    emailPurchaseOutcomes: true,
    emailHandEnrollments: true,
  });

  // Counts toggles still saving; a refetch landing meanwhile must not flip them back.
  const [saving, setSaving] = useState(0);
  const { data, error, reload } = useLoad<{ profile: Profile }>(status === "authenticated" ? '/api/profile' : null);
  useSeedForm(data, saving > 0, ({ profile }) => {
    const s = profile.notificationSettings || {};
    setSettings({
      emailCheckinReceipts: s.emailCheckinReceipts || false,
      emailDependentCheckins: s.emailDependentCheckins || false,
      notifyNewPrograms: s.notifyNewPrograms !== undefined ? s.notifyNewPrograms : true,
      emailPurchaseOutcomes: s.emailPurchaseOutcomes !== false,
      emailHandEnrollments: s.emailHandEnrollments !== false,
    });
  });

  useEffect(() => {
    if (status === "unauthenticated") router.push('/');
  }, [status, router]);

  // Each toggle persists immediately — no save button. Optimistic flip,
  // revert on failure so a checkbox never lies about what's in the DB.
  // The PATCH replaces every setting, so hidden boxes' stored values go with it.
  const persist = async (patch: Partial<typeof settings>) => {
    const prev = settings;
    const next = { ...settings, ...patch };
    setSettings(next);
    setSaving((n) => n + 1);
    try {
      await api('/api/profile', { method: 'PATCH', body: JSON.stringify({ notificationSettings: next }) });
    } catch (e) {
      setSettings(prev);
      showError(errorMessage(e));
    } finally {
      setSaving((n) => n - 1);
    }
  };

  if (status === "loading" || (!data && !error)) {
    return <PageLoader />;
  }

  if (!session) return null; // Fallback while router redirects

  return (
    <PageContainer>
      <Card withBorder radius="md" padding="lg" maw={620}>
        <Title order={1}>Communication</Title>
        <Text c="dimmed" mb="lg">Manage your email and notification preferences.</Text>

        {error && <LoadError what="your settings" message={error} onRetry={reload} />}

        {data && (<>
        <Stack>
          {/* Every preference is delivered by email, so all are disabled without one. */}
          {options.map((opt) => (
            <Tooltip
              key={opt.key}
              label="Add an email to enable communication"
              disabled={hasEmail}
            >
              <Checkbox
                checked={settings[opt.key]}
                disabled={!hasEmail}
                onChange={(e) => persist({ [opt.key]: e.currentTarget.checked })}
                label={opt.label}
              />
            </Tooltip>
          ))}
        </Stack>

        </>)}

      </Card>
    </PageContainer>
  );
}
