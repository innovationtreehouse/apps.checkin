/** Each database guard on the application tracks' rows, with the statement that drops it. */
const DROPS = {
    MembershipPayment_shopifyOrderId_key: 'DROP INDEX "MembershipPayment_shopifyOrderId_key"',
    MembershipPayment_one_unrefunded_paying: 'DROP INDEX "MembershipPayment_one_unrefunded_paying"',
    PaymentPlanRequest_one_open: 'DROP INDEX "PaymentPlanRequest_one_open"',
    process_household_owner: 'ALTER TABLE "OrgMembershipProcess" DROP CONSTRAINT "process_household_owner"',
    process_check_review_owner: 'ALTER TABLE "OrgMembershipProcess" DROP CONSTRAINT "process_check_review_owner"',
    process_person_owner: 'ALTER TABLE "OrgMembershipProcess" DROP CONSTRAINT "process_person_owner"',
    signing_request_one_owner: 'ALTER TABLE "SigningRequest" DROP CONSTRAINT "signing_request_one_owner"',
};

export type Guard = keyof typeof DROPS;

type RawTx = { $executeRawUnsafe(query: string): Promise<number> };
type TransactionClient<Tx extends RawTx> = {
    $transaction<R>(fn: (tx: Tx) => Promise<R>, options?: { timeout?: number }): Promise<R>;
};

class RollBack extends Error {}

/**
 * Runs `check` in a transaction of `client` that drops `guards` first and always rolls back,
 * so it can build the rows those guards refuse, as rows from before them, and assert on them
 * through `tx`. Pass `fixtureClient`.
 */
export async function withoutGuards<Tx extends RawTx>(
    client: TransactionClient<Tx>,
    guards: Guard[],
    check: (tx: Tx) => Promise<void>,
): Promise<void> {
    try {
        await client.$transaction(async (tx) => {
            for (const guard of guards) await tx.$executeRawUnsafe(DROPS[guard]);
            await check(tx);
            throw new RollBack();
        }, { timeout: 60_000 });
    } catch (e) {
        if (!(e instanceof RollBack)) throw e;
    }
}
