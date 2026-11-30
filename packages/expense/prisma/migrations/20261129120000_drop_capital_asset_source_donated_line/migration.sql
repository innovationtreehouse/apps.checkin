BEGIN;

ALTER TABLE "capital_assets" DROP COLUMN "source_donated_line_id";

COMMIT;
