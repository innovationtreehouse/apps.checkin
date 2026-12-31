"use client";

import { useSession } from "next-auth/react";
import { useOrgTime } from "@/components/TimezoneProvider";
import { useLoad } from "@/lib/api";
import type { AgeFacts } from "@/lib/programAge";
import { payerRefusal } from "@/lib/programs/rules/payerRefusal";

type Household = { household: { householdMembers?: (AgeFacts & { id: number; isHouseholdLead?: boolean })[] } | null };

/**
 * Whether a household lead must pay for the viewer's own program place; undefined until
 * known. The session holds only an age band, so the exact age is read from the viewer's
 * household row, and only when `check` is set. The server decides again at checkout.
 */
export function useLeadMustPay(check: boolean): boolean | undefined {
  const { today } = useOrgTime();
  const { data: session } = useSession();
  const viewer = session?.user;
  const { data } = useLoad<Household>(check && viewer && !viewer.householdLead ? "/api/household" : null);
  if (viewer?.householdLead) return false;
  if (!data) return undefined;
  const self = data.household?.householdMembers?.find((m) => m.id === viewer?.id);
  return !!self && payerRefusal({ isLead: !!self.isHouseholdLead, payer: self, ownPlaceOnly: true, today: today() }) !== null;
}
