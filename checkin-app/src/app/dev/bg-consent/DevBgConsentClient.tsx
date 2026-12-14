"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { errorMessage, FAILURE_TEXT, HttpError } from "@checkin/component-ui";
import { api } from "@/lib/api";

/**
 * Dev background-check consent mock UI (the page 404s off a dev instance). Stands in
 * for Averity's hosted consent page: "Consent (DEV)" marks the caller's own check
 * started via the dev endpoint, then lands back on /membership. Inline styles match the sibling dev tool
 * (dev/zoho-sign).
 */
export default function DevBgConsentClient() {
    const router = useRouter();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function consent() {
        setBusy(true);
        setError(null);
        try {
            await api("/api/dev/bg-consent/complete", { method: "POST" });
            router.push("/membership");
        } catch (e) {
            setError(consentFailure(e));
            setBusy(false);
        }
    }

    const btn: React.CSSProperties = {
        padding: "0.5rem 1rem",
        borderRadius: 6,
        border: "none",
        background: "#059669",
        color: "#fff",
        fontWeight: 600,
        cursor: busy ? "default" : "pointer",
        opacity: busy ? 0.5 : 1,
    };

    return (
        <div style={{ maxWidth: 640 }}>
            <h1 style={{ fontSize: "1.5rem", fontWeight: 600, margin: 0 }}>Background check (mock)</h1>
            <p style={{ opacity: 0.7, fontSize: "0.85rem", marginTop: "0.5rem" }}>
                Averity is mocked on this instance (no consent URL). This stands in for the hosted
                consent page — <strong>DEV, NOT A REAL BACKGROUND CHECK</strong>. Confirming marks
                your check started and puts it in the reviewers&apos; queue.
            </p>

            {error && <p style={{ color: "#b91c1c", marginTop: "1rem" }}>{error}</p>}

            <div style={{ marginTop: "1.5rem" }}>
                <button onClick={consent} disabled={busy} style={btn}>
                    {busy ? "Recording…" : "Consent to background check (DEV)"}
                </button>
            </div>
        </div>
    );
}

/** A refusal names its status; one with no words of its own points at the server logs. */
function consentFailure(e: unknown): string {
    if (!(e instanceof HttpError)) return errorMessage(e);
    return e.message === FAILURE_TEXT ? `Consent failed (${e.status}). Check server logs.` : `${e.message} (${e.status})`;
}
