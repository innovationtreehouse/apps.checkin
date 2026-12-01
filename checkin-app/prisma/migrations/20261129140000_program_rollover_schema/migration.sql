-- Program rollover and leader reservations: additive schema only, with no writer.
BEGIN;

-- CreateEnum
CREATE TYPE "ReservationNoticeKind" AS ENUM ('RESERVED', 'RELEASED');

-- AlterTable
ALTER TABLE "Program" ADD COLUMN "previousRunId" INTEGER,
ADD COLUMN "ongoing" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "ongoingReminderSentAt" TIMESTAMP(3),
ADD COLUMN "reservationsEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "confirmationDeadline" DATE,
ADD COLUMN "confirmationReminderDays" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
ADD COLUMN "confirmationRemindersSetAt" TIMESTAMP(3),
ADD COLUMN "confirmationRemindersSent" INTEGER[] DEFAULT ARRAY[]::INTEGER[];

-- AlterTable
ALTER TABLE "ProgramParticipant" ADD COLUMN "reservedById" INTEGER,
ADD COLUMN "reservedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "ProgramAdministrator" (
    "programId" INTEGER NOT NULL,
    "personId" INTEGER NOT NULL,

    CONSTRAINT "ProgramAdministrator_pkey" PRIMARY KEY ("programId","personId")
);

-- CreateTable
CREATE TABLE "ReservationNotice" (
    "id" SERIAL NOT NULL,
    "personId" INTEGER NOT NULL,
    "programId" INTEGER NOT NULL,
    "kind" "ReservationNoticeKind" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "ReservationNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Program_previousRunId_key" ON "Program"("previousRunId");

-- CreateIndex
CREATE INDEX "ProgramAdministrator_personId_idx" ON "ProgramAdministrator"("personId");

-- CreateIndex
CREATE INDEX "ReservationNotice_sentAt_idx" ON "ReservationNotice"("sentAt");

-- AddForeignKey
ALTER TABLE "Program" ADD CONSTRAINT "Program_previousRunId_fkey" FOREIGN KEY ("previousRunId") REFERENCES "Program"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramParticipant" ADD CONSTRAINT "ProgramParticipant_reservedById_fkey" FOREIGN KEY ("reservedById") REFERENCES "Person"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramAdministrator" ADD CONSTRAINT "ProgramAdministrator_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProgramAdministrator" ADD CONSTRAINT "ProgramAdministrator_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReservationNotice" ADD CONSTRAINT "ReservationNotice_personId_fkey" FOREIGN KEY ("personId") REFERENCES "Person"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReservationNotice" ADD CONSTRAINT "ReservationNotice_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
