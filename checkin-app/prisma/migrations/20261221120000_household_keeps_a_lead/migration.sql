-- A commit may not leave a household with members but no lead. The check runs at commit,
-- so one transaction may drop a lead and name the next. "Lead" is Person."isHouseholdLead",
-- counted over every Person row of the household, as the System Status count reads it.
BEGIN;

-- The Household row lock serializes the check with every other commit of that household
-- and with the app's FOR UPDATE household locks, so two commits cannot each count the
-- other's lead. NO KEY UPDATE leaves the foreign-key KEY SHARE locks a Person write takes
-- unblocked. app.include_archived lets the lock reach an archived household through its
-- row security. The body sets it, because a SET clause on the function needs a superuser,
-- and restores it, because set_config holds until the transaction ends.
CREATE FUNCTION "household_keeps_a_lead"() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    h integer;
    include_archived text := current_setting('app.include_archived', true);
BEGIN
    PERFORM set_config('app.include_archived', 'on', true);
    FOR h IN
        SELECT DISTINCT id FROM unnest(CASE TG_OP
            WHEN 'INSERT' THEN ARRAY[NEW."householdId"]
            WHEN 'DELETE' THEN ARRAY[OLD."householdId"]
            ELSE ARRAY[OLD."householdId", NEW."householdId"]
        END) AS id ORDER BY id
    LOOP
        PERFORM 1 FROM "Household" WHERE id = h FOR NO KEY UPDATE;
        IF EXISTS (SELECT 1 FROM "Person" WHERE "householdId" = h)
           AND NOT EXISTS (SELECT 1 FROM "Person" WHERE "householdId" = h AND "isHouseholdLead") THEN
            RAISE EXCEPTION 'Household % has members but no lead.', h
                USING ERRCODE = 'check_violation',
                      HINT = 'Make another member its lead in the same transaction.';
        END IF;
    END LOOP;
    PERFORM set_config('app.include_archived', coalesce(include_archived, ''), true);
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "Person_household_keeps_a_lead"
    AFTER INSERT OR DELETE OR UPDATE OF "householdId", "isHouseholdLead" ON "Person"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION "household_keeps_a_lead"();

COMMIT;
