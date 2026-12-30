import { db } from "./index";

export async function nextProvisionalSequenceId(): Promise<number> {
  const row = await db.provisionalPartSequence.create({ data: {} });
  return row.id;
}
