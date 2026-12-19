import { describeRebuildError, rebuildSeed } from "../src/lib/dev/rebuildSeed";
import { DevResetRefused } from "../src/lib/dev/reset";

/**
 * Seeds dev once db-rebuild-dev.yml has rebuilt checkin's schema (docs/ops/dev-instance.md, "Rebuild").
 *
 *   node checkin-app/dev-rebuild-seed.mjs             (dev, one-off task in the image)
 */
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
