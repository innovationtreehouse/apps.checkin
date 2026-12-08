"use client";

import { Stack } from "@mantine/core";
import { BadgeScanChart, ConfigHealthBox, CronRunsBox, KioskHeartbeatBox, LeadEmailBox, ProblemsBox, SReadDiagnosticsBox, SystemVersionBox } from "@/components/admin/SystemHealthPanels";

export default function SystemStatusHealthPage() {
  return (
    <Stack>
      <ProblemsBox />

      <ConfigHealthBox />

      <LeadEmailBox />

      <CronRunsBox />

      <SReadDiagnosticsBox />

      <SystemVersionBox />

      <KioskHeartbeatBox />

      <BadgeScanChart />
    </Stack>
  );
}
