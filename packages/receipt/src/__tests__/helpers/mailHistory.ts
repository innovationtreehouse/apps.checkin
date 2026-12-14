import type { MailHistoryExpired, MailHistoryPage, MailHistoryRecord } from "../../contract";

/**
 * Messages by id with a Gmail-style change history: setting a message writes a record bringing it
 * in, and `touch` writes one that brings nothing in, as reading or labelling mail does.
 */
export class HistoryMailbox<T> extends Map<string, T> {
  readonly records: MailHistoryRecord[] = [];
  /** The mailbox's current history ID. */
  position = 1000n;
  /** History before this ID is gone, as Gmail drops history after about a week. */
  keptFrom = 0n;
  /** Records per history page. */
  pageSize = 500;

  override set(id: string, value: T): this {
    super.set(id, value);
    this.write([id]);
    return this;
  }

  /** Writes `n` records that bring nothing in. */
  touch(n = 1): void {
    for (let i = 0; i < n; i++) this.write([]);
  }

  /** Writes one record bringing in these messages, such as mail moved out of Spam. */
  write(arrivals: string[]): void {
    this.position++;
    this.records.push({ id: String(this.position), arrivals });
  }

  /** Forgets all history so far, as Gmail does once a start ID is too old. */
  expire(): void {
    this.keptFrom = this.position + 1n;
  }

  currentHistoryId(): string {
    return String(this.position);
  }

  /** One page of records after `startId`; the page token is the offset into them. */
  history(startId: string, pageToken?: string): MailHistoryPage | MailHistoryExpired {
    if (BigInt(startId) < this.keptFrom - 1n) return { status: "expired" };
    const after = this.records.filter((r) => BigInt(r.id) > BigInt(startId));
    const from = Number(pageToken ?? 0);
    const records = after.slice(from, from + this.pageSize);
    const next = from + this.pageSize;
    return { status: "page", records, mailboxHistoryId: this.currentHistoryId(), ...(next < after.length && { nextPageToken: String(next) }) };
  }
}
