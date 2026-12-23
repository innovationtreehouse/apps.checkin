"use client";
// The screen lives in the receipt library.
import { useSession } from "next-auth/react";
import ConfirmReceiptsPage from "@checkin/receipt/pages/confirm";
import { canSubmitReceipts } from "@/lib/volunteer";

export default function Page() {
  return <ConfirmReceiptsPage canOpenReceipts={canSubmitReceipts(useSession().data?.user)} />;
}
