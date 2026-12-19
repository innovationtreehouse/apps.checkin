/**
 * The QuickBooks sandbox setup (packages/quickbooks/scripts/sandbox-setup.ts) as dev runs it, with the
 * token dev's app holds: the refresher Lambda's. Run by .github/workflows/dev-setup.yml in the dev app's
 * task, so no consent token file and no client secret leave AWS.
 *
 * Needs CHECKIN_ENV=dev, QBO_REFRESHER_FN, QBO_ENVIRONMENT=sandbox, QBO_REALM_ID,
 * QBO_SANDBOX_REALM_ALLOWED and QBO_DEV_CLIENT_ID: the dev app task definition's QuickBooks settings.
 */
import { qboEnvFromEnv } from "@checkin/quickbooks";
import { invokeQboRefresher, lambdaAccessTokenSource } from "../src/lib/quickbooks/client";
import { assertSandboxSetupTarget } from "../../packages/quickbooks/src/sandboxSetup";
import { runSandboxSetup } from "../../packages/quickbooks/scripts/sandboxSetupRun";

async function main(): Promise<number> {
    const env = process.env;
    if (env.CHECKIN_ENV !== "dev") throw new Error("dev-sandbox-setup: runs only on CHECKIN_ENV=dev");
    const missing = ["QBO_REFRESHER_FN", "QBO_REALM_ID", "QBO_SANDBOX_REALM_ALLOWED", "QBO_DEV_CLIENT_ID"].filter((k) => !env[k]);
    const { QBO_REFRESHER_FN: functionName, QBO_REALM_ID: realmId } = env;
    if (missing.length || !functionName || !realmId) throw new Error(`dev-sandbox-setup: the dev task definition lacks ${missing.join(", ")}`);

    const realm = { env: qboEnvFromEnv(), realmId };
    let clientId = "";
    const tokens = lambdaAccessTokenSource({
        functionName,
        realmId,
        checkinEnv: "dev",
        devClientId: env.QBO_DEV_CLIENT_ID,
        invoke: async (fn) => {
            const answer = await invokeQboRefresher(fn);
            const keys = typeof answer === "object" && answer !== null && "clientId" in answer ? answer.clientId : undefined;
            clientId = typeof keys === "string" ? keys : "";
            return answer;
        },
    });
    // The source refuses a token for another company; the guard then checks the keys the token came from.
    await tokens.current();
    assertSandboxSetupTarget(realm, env, clientId);
    return runSandboxSetup(realm, tokens);
}

main().then(
    (code) => process.exit(code),
    (e: unknown) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    },
);
