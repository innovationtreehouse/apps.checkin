import prisma from "../src/lib/prisma";
import { AdoptionRefused, runAgreementVersionAdoption } from "../src/lib/membership/contract/agreementVersionAdoption";

/**
 * Adopts membership agreement 7 and Key Volunteer Agreement 2 and records every
 * existing signature against them (docs/in-design/AGREEMENT_DOCUMENT_VERSIONS.md,
 * "Running the adoption script"). Prints the result as JSON; a re-run once adopted
 * prints `already-adopted` and writes nothing.
 *
 *   npx tsx scripts/adopt-agreement-versions.ts --adopted-by=<personId>     (local, from checkin-app/)
 *   node checkin-app/adopt-agreement-versions.mjs --adopted-by=<personId>   (one-off task in the image)
 */

const USAGE = "--adopted-by=<personId> is required: the Board member who adopted the versions.";

function parseAdoptedBy(argv: string[]): number {
    const arg = argv.find((a) => a.startsWith("--adopted-by="));
    const id = Number(arg?.slice("--adopted-by=".length));
    if (!Number.isInteger(id) || id <= 0) throw new AdoptionRefused(USAGE);
    return id;
}

async function main(): Promise<void> {
    const adoptedById = parseAdoptedBy(process.argv.slice(2));
    // A plain query first, so the client's retry rides out an Aurora resume before the transaction opens.
    await prisma.boardSettings.findUnique({ where: { id: 1 }, select: { id: true } });
    const result = await runAgreementVersionAdoption(prisma, adoptedById);
    console.log(JSON.stringify(result, null, 2));
}

main()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
        if (error instanceof AdoptionRefused) {
            console.error(`adopt-agreement-versions refused: ${error.message}`);
        } else {
            console.error("adopt-agreement-versions failed; nothing was written.", error);
        }
        process.exit(1);
    });
