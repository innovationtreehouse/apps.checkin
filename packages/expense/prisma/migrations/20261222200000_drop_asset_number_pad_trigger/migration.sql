-- The app formats every asset number with three digits, so the database no longer pads them.
BEGIN;

DROP TRIGGER "capital_assets_pad_asset_numbers" ON "capital_assets";
DROP FUNCTION "pad_asset_numbers"();

COMMIT;
