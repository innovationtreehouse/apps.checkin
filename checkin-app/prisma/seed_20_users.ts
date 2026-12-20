import { PrismaClient } from '../src/generated/prisma/client'
import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import * as dotenv from 'dotenv'
import { APP_TIMEZONE, calendarDayIn } from '../src/lib/time'

dotenv.config()

const connectionString = `${process.env.DATABASE_URL}`
const pool = new Pool({ connectionString })
const adapter = new PrismaPg(pool)
const prisma = new PrismaClient({ adapter })

async function main() {
    console.log("Adding 20 test members and marking them as present...")
    const settings = await prisma.appSettings.findUnique({ where: { id: 1 }, select: { timezone: true } })
    const memberSince = calendarDayIn(new Date(), settings?.timezone ?? APP_TIMEZONE)
    for (let i = 1; i <= 20; i++) {
        // The member leads their own household from the statement that creates both.
        const participant = await prisma.person.create({
            data: {
                email: `testmember${i}@example.com`,
                name: `Test Member ${i}`,
                isDeclaredAdult: true,
                isHouseholdLead: true,
                household: { create: { name: `Test Family ${i}`, line1: `123 Test St ${i}` } },
            }
        })
        const household = { id: participant.householdId }

        // Create membership
        await prisma.orgMembership.create({
            data: {
                status: 'ACTIVE',
                householdId: household.id,
                memberSince
            }
        })

        // Mark them as arrivedAt so they show up as "present" just in case limitToPresent is true
        await prisma.visit.create({
            data: {
                personId: participant.id,
                arrivedAt: new Date()
            }
        })
        
        console.log(`Added Test Member ${i} and marked as present.`);
    }
    console.log("Done!");
}

main().catch(console.error).finally(() => prisma.$disconnect())
