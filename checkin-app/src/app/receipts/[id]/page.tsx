"use client";
// The screen lives in the receipt library; opened from Finance review it returns there.
import { useSession } from "next-auth/react";
import ReceiptDetailPage from "@checkin/receipt/pages/detail";
import { FINANCE_REVIEW_PATH } from "@/lib/nav/sections/finance";
import { canSubmitReceipts } from "@/lib/volunteer";

export default function Page() {
  return <ReceiptDetailPage queueBase={FINANCE_REVIEW_PATH} canSubmit={canSubmitReceipts(useSession().data?.user)} />;
}
