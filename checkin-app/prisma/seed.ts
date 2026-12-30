import { PrismaClient } from '../src/generated/prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import * as dotenv from 'dotenv'
import { seedBaseline, seedReceiptMailSubmitter } from '../src/lib/dev/seed-helpers'
import { registerRootClient } from '../src/lib/db-client'
import { asFixtureClient } from '../src/lib/dev/fixtureClient'
import { seedLibraries } from '../src/lib/dev/seedLibraries'
import { bindLibraryRuntimes } from '../src/lib/dev/bindLibraries'
import { seedExpenseThresholds, seedPipelineFromCli } from '../src/lib/dev/seedPipeline'

dotenv.config()

const connectionString = `${process.env.DATABASE_URL}`
const pool = new Pool({ connectionString })
const adapter = new PrismaPg(pool)
const prisma = registerRootClient(asFixtureClient(new PrismaClient({ adapter })))

// The seed logic lives in src/lib/dev/seed-helpers.ts so the dashboard reset/macros share one
// source of truth with this CLI seed (docs/ops/dev-instance.md, "Macros").
async function main() {
    await seedBaseline(prisma)
    // The library seeds write fixture rows, so only a local instance seeds them from here.
    if (process.env.CHECKIN_ENV !== 'local') return
    await seedReceiptMailSubmitter(prisma)
    bindLibraryRuntimes()
    await seedExpenseThresholds(prisma)
    const missing = await seedLibraries(prisma)
    if (missing.length) {
        console.log(`Library seeds skipped, no database for: ${missing.join(', ')}`)
        return
    }
    console.log(await seedPipelineFromCli(prisma))
}

main()
    .catch((e) => {
        console.error(e)
        process.exit(1)
    })
    .finally(async () => {
        await prisma.$disconnect()
    })
