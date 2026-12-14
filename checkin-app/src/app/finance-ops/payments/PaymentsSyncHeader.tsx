"use client";

import { Button, Group, Text } from '@mantine/core';
import { describeSyncStatus, type SyncStatus } from './payments';

export function PaymentsSyncHeader({ checkOwed, checking, syncing, syncStatus, canResolve, onRunCheck, onSync }: {
  checkOwed: boolean;
  checking: boolean;
  syncing: boolean;
  syncStatus: SyncStatus | null;
  canResolve: boolean;
  onRunCheck: () => void;
  onSync: () => void;
}) {
  return (
    <>
      <Group justify="space-between" align="flex-start" wrap="nowrap">
        {canResolve ? (
          <Text c="dimmed">
            Reconciler-detected Shopify payment problems awaiting board review. Nothing here is changed
            automatically — acknowledge to mark a problem as seen, or resolve once you&apos;ve handled it
            (e.g. in Shopify or on the membership record).
          </Text>
        ) : (
          <Text c="dimmed">
            Reconciler-detected Shopify payment problems awaiting board review. Nothing here is changed
            automatically; the Board acknowledges and resolves each problem.
          </Text>
        )}
        <Group gap="xs" wrap="nowrap" style={{ flexShrink: 0 }}>
          {checkOwed && (
            <Button variant="light" onClick={onRunCheck} loading={checking} disabled={syncing}>
              Run the payment check
            </Button>
          )}
          <Button variant="light" onClick={onSync} loading={syncing} disabled={checking}>
            Sync Shopify now
          </Button>
        </Group>
      </Group>

      <Text size="sm" c="dimmed">
        Shopify data syncs automatically once a day. If you&apos;ve just changed something in Shopify
        and want it reflected here sooner, sync now.
      </Text>
      {syncStatus && describeSyncStatus(syncStatus).map((line) => (
        <Text key={line} size="sm" c="dimmed">{line}</Text>
      ))}
    </>
  );
}
