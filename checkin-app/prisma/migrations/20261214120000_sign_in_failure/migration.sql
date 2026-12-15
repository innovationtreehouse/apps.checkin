BEGIN;

-- CreateTable
CREATE TABLE "SignInFailure" (
    "signIn" TEXT NOT NULL,
    "reason" TEXT,
    "failingSince" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignInFailure_pkey" PRIMARY KEY ("signIn")
);

COMMIT;
