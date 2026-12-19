"use client";

import { Stack } from "@mantine/core";
import { BadgeScanChart, ConfigHealthBox, CronRunsBox, KioskHeartbeatBox, ProblemsBox, SReadDiagnosticsBox, SystemVersionBox } from "@/components/admin/SystemHealthPanels";

export default function SystemStatusHealthPage() {
  return (
    <Stack>
      <ProblemsBox />

      <ConfigHealthBox />

      <CronRunsBox />

      <SReadDiagnosticsBox />

      <SystemVersionBox />

      <KioskHeartbeatBox />

      <BadgeScanChart />
    </Stack>
  );
}
