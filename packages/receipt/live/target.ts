// The Gmail live checks' target: the refresher's answer, admitted by the three guards of
// docs/ops/vendor-assumptions.md "Guards". The token is never printed or put in an error.
import { readFileSync } from "node:fs";
import { createGmailProbe, createGmailReader } from "../src/lib/gmail";

export const READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

export interface LiveTarget {
  mailbox: string;
  accessToken: string;
}

const norm = (address: string | undefined) => address?.trim().toLowerCase() || undefined;

/**
 * Admits the refresher's `{ action: "current" }` answer only when its mailbox is the one the
 * workflow pins (GMAIL_LIVE_MAILBOX), which must equal GMAIL_LIVE_ALLOWED_MAILBOX, and is not
 * RECEIPT_PROD_MAILBOX_ADDRESS, which must be set.
 */
export function liveTarget(answer: unknown, env: Record<string, string | undefined>): LiveTarget {
  const v = (typeof answer === "object" && answer !== null ? answer : {}) as Record<string, unknown>;
  const { accessToken, mailbox } = v;
  if (typeof accessToken !== "string" || !accessToken || typeof mailbox !== "string") {
    throw new Error("The refresher's answer is not a Gmail token");
  }
  const prod = norm(env.RECEIPT_PROD_MAILBOX_ADDRESS);
  const pinned = norm(env.GMAIL_LIVE_MAILBOX);
  const allowed = norm(env.GMAIL_LIVE_ALLOWED_MAILBOX);
  if (!prod) throw new Error("RECEIPT_PROD_MAILBOX_ADDRESS must be set, so the production mailbox can be refused");
  if (!pinned || !allowed || pinned !== allowed) throw new Error("GMAIL_LIVE_MAILBOX must equal GMAIL_LIVE_ALLOWED_MAILBOX");
  if (norm(mailbox) !== allowed) throw new Error("The refresher holds a mailbox other than GMAIL_LIVE_ALLOWED_MAILBOX");
  if (allowed === prod) throw new Error("The allowed mailbox is the production receipt mailbox");
  return { mailbox: allowed, accessToken };
}

/** The shape guard: the token carries exactly gmail.readonly, so no check can change the mailbox. */
export function assertReadonly(scopes: string[]): void {
  if (scopes.length !== 1 || scopes[0] !== READONLY_SCOPE) {
    throw new Error(`The token's scopes are not exactly gmail.readonly (${scopes.length} granted)`);
  }
}

/** The target from the token file the workflow wrote (GMAIL_LIVE_TOKEN_FILE). */
export function loadLiveTarget(env: Record<string, string | undefined> = process.env): LiveTarget {
  const file = env.GMAIL_LIVE_TOKEN_FILE;
  if (!file) throw new Error("GMAIL_LIVE_TOKEN_FILE must name the refresher's answer");
  let answer: unknown;
  try {
    answer = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("GMAIL_LIVE_TOKEN_FILE does not hold JSON");
  }
  return liveTarget(answer, env);
}

/** The reader and probe on the admitted mailbox. */
export function live(target: LiveTarget = loadLiveTarget()) {
  const token = async () => target.accessToken;
  return { mailbox: target.mailbox, token, reader: createGmailReader(target.mailbox, token), probe: createGmailProbe(target.mailbox, token) };
}

/** Days back the checks look for the newest inbound message. */
export const SAMPLE_DAYS = 7;
