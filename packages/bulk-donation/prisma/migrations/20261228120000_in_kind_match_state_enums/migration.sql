BEGIN;

CREATE TYPE "InKindMatchState" AS ENUM ('CREATED', 'DISMISSED', 'DRIFT', 'MATCHED', 'NEEDS_ACCOUNT', 'NEEDS_FINANCE', 'POSTING', 'POST_FAILED', 'UNBOOKED');
CREATE TYPE "InKindSource" AS ENUM ('manual', 'receipt');
CREATE TYPE "InKindBookingSide" AS ENUM ('expense', 'journal', 'revenue');

ALTER TABLE "in_kind_postings"
  ALTER COLUMN "match_state" TYPE "InKindMatchState" USING "match_state"::"InKindMatchState",
  ALTER COLUMN "source" TYPE "InKindSource" USING "source"::"InKindSource";

ALTER TABLE "in_kind_bookings"
  ALTER COLUMN "match_state" TYPE "InKindMatchState" USING "match_state"::"InKindMatchState",
  ALTER COLUMN "source" TYPE "InKindSource" USING "source"::"InKindSource",
  ALTER COLUMN "side" TYPE "InKindBookingSide" USING "side"::"InKindBookingSide";

ALTER TABLE "in_kind_donor_letters"
  ALTER COLUMN "source" TYPE "InKindSource" USING "source"::"InKindSource";

COMMIT;
