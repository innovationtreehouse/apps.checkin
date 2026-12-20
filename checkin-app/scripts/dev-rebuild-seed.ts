import { describeRebuildError, rebuildSeed } from "../src/lib/dev/rebuildSeed";
import { DevResetRefused } from "../src/lib/dev/reset";

/**
 * Seeds dev once db-rebuild-dev.yml has rebuilt checkin's schema (docs/ops/dev-instance.md, "Rebuild").
 *
 *   node checkin-app/dev-rebuild-seed.mjs             (dev, one-off task in the image)
 *   node checkin-app/dev-rebuild-seed.mjs --check     (loads every module, touches no database, exits)
 */
// The imports above have run by now, so a module that throws at load has already failed the check.
if (process.argv.includes("--check")) {
    console.log("dev-rebuild-seed loads");
    process.exit(0);
}

rebuildSeed()
    .then((lines) => {
        for (const line of lines) console.log(line);
        process.exit(0);
    })
    .catch((error: unknown) => {
        console.error(
            error instanceof DevResetRefused
                ? "dev-rebuild-seed refused: not the dev database"
                : `dev-rebuild-seed failed: ${describeRebuildError(error)}`,
        );
        process.exit(1);
    });
