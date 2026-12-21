-- Asset numbers hold at least three digits: ITFA02 is ITFA002. Longer numbers are left alone.
BEGIN;

-- Pads on every write, so a release that formats two digits cannot store ITFA02 beside ITFA002:
-- its insert meets the unique index on (org_id, asset_number).
CREATE FUNCTION "pad_asset_numbers"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW."asset_number" ~ '^ITFA[0-9]{1,2}$' THEN
        NEW."asset_number" := 'ITFA' || lpad(substr(NEW."asset_number", 5), 3, '0');
    END IF;
    IF NEW."parent_asset_number" ~ '^ITFA[0-9]{1,2}$' THEN
        NEW."parent_asset_number" := 'ITFA' || lpad(substr(NEW."parent_asset_number", 5), 3, '0');
    END IF;
    RETURN NEW;
END;
$$;

-- Creating the trigger locks out other writers until COMMIT, so no row slips in unpadded.
CREATE TRIGGER "capital_assets_pad_asset_numbers"
    BEFORE INSERT OR UPDATE OF "asset_number", "parent_asset_number" ON "capital_assets"
    FOR EACH ROW EXECUTE FUNCTION "pad_asset_numbers"();

-- The trigger does the padding. Two rows that would share a number fail on the unique index.
UPDATE "capital_assets"
SET "asset_number" = "asset_number", "parent_asset_number" = "parent_asset_number"
WHERE "asset_number" ~ '^ITFA[0-9]{1,2}$' OR "parent_asset_number" ~ '^ITFA[0-9]{1,2}$';

COMMIT;
