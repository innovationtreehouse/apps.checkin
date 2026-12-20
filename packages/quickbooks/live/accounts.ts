// The sandbox accounts the writing checks book to, picked by type so no sample-company name is assumed.
import type { QuickBooksClient } from "../src/client";

export interface SandboxAccounts {
  bank: string;
  income: string;
  expense: string;
}

export async function sandboxAccounts(client: QuickBooksClient): Promise<SandboxAccounts> {
  const accounts = await client.accounts();
  const ofType = (type: string): string => {
    const hit = accounts.find((a) => a.AccountType === type && a.Active !== false && !a.FullyQualifiedName.includes(":"));
    if (!hit) throw new Error(`The sandbox has no active ${type} account`);
    return hit.Id;
  };
  return { bank: ofType("Bank"), income: ofType("Income"), expense: ofType("Expense") };
}
